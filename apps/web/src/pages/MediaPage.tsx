import {
  fitMediaFiles,
  MEDIA_REF_LIMITS,
  MEDIA_TARGET_KIND,
  type MediaFileSet,
  type MediaFileTarget,
  type MediaGenerationView,
  type MediaGenKind,
  type MediaInputMode,
  type MediaModel,
  type MediaModeSpec,
  type MediaRef,
  type MediaRefFile,
  type MediaRefKind,
  mediaAspects,
  mediaDropTarget,
  mediaMissing,
  mediaModeFor,
  mediaModelFacts,
  mediaModeSpec,
  mediaModes,
  mediaModeWords,
  mediaNamesMode,
  mediaPrice,
  mediaRequestFiles,
  mediaServiceMode,
  mediaUnreached,
  modelBrand,
  NO_MEDIA_FILES,
  pickMediaMode,
  useArtifact,
  useDriveMediaRef,
  useGenerateMedia,
  useMediaGenerations,
  useMediaOverview,
  useMediaQuote,
  useUploadMediaRef,
} from "@talos/client";
import { errorText, isGone } from "@talos/client/lib/errors";
import { dayLabel } from "@talos/client/lib/format";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Field,
  FormStack,
  GroupHeading,
  Icon,
  PageHeader,
  Segmented,
  Select,
  Spinner,
  Switch,
  Textarea,
  Tip,
} from "@talos/ui";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useArtifactViewer, type ViewerItem } from "@/components/artifacts/artifact-viewer-context";
import type { MediaMake } from "@/components/artifacts/ImageLightbox";
import { ErrorState, LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { PackPicker, PackTrust, useTopupReturnHere } from "@/components/wallet/PackPicker";
import { useToast } from "@/lib/toast";
import { dragHasFiles, MediaInput, type PendingFile } from "./media/MediaInput";
import { MediaLibrary } from "./media/MediaLibrary";
import "./media.css";
import { ModelMark } from "./media/ModelMark";

/** The library stays available independently of the catalog and the optional wallet. */
export function MediaPage() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const overview = useMediaOverview(org.id);
  const [buying, setBuying] = useState(false);
  const search = useSearch({ strict: false }) as {
    topup?: string;
    ref?: string;
    refKind?: "image" | "video";
    make?: MediaMake;
  };
  const fmt = (n: number) => n.toLocaleString(i18n.language);
  // A file brought here (the chat's "Usar na Mídia", the viewer's Variar, Editar, Virar vídeo) starts the form afresh
  // with it, and stays the form's after it leaves the address: brought again, even while here, it starts again.
  const arrivalOf = (n: number) =>
    search.ref
      ? { id: search.ref, kind: search.refKind ?? "image", ...(search.make ? { make: search.make } : {}), n }
      : null;
  const [arrival, setArrival] = useState(() => arrivalOf(1));
  const seen = useRef(search.ref ? `${search.ref}|${search.make ?? ""}` : "");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the address is what changes; arrivalOf reads it
  useEffect(() => {
    if (!search.ref) {
      seen.current = "";
      return;
    }
    const key = `${search.ref}|${search.make ?? ""}`;
    if (key === seen.current) return;
    seen.current = key;
    setArrival((a) => arrivalOf((a?.n ?? 0) + 1));
  }, [search.ref, search.refKind, search.make]);
  // Back from Mercado Pago: said once, then `?topup` leaves the address (the same as Doug Wallet's page).
  const { pending } = useTopupReturnHere(search.topup, "/org/$orgId/media");

  const data = overview.isError ? undefined : overview.data;
  const ready = data && data.models.length > 0;
  const unavailable = !data && mediaUnreached(overview.error);
  const setup = (data?.local && !ready) || (!data && isGone(overview.error));
  return (
    <div className="page page--list media-page">
      <PageHeader
        title={t("mediaGen.title")}
        meta={t("mediaGen.subtitle")}
        actions={
          data &&
          !data.local && (
            <div className="media-wallet">
              <span className="media-wallet__balance">
                <Icon name="coin" size={16} />
                {t("mediaGen.credits", { count: data.balance, formatted: fmt(data.balance) })}
              </span>
              {data.canTopUp && (
                <Button variant="default" icon="plus" onClick={() => setBuying(true)}>
                  {t("mediaGen.topup.button")}
                </Button>
              )}
            </div>
          )
        }
      />
      {pending && <p className="media-note">{t("wallet.topup.pending")}</p>}
      {overview.isLoading && <LoadingCards count={2} />}
      {unavailable || setup ? (
        <EmptyState
          icon="image"
          title={t(unavailable ? "mediaGen.unreached.title" : "mediaGen.off.title")}
          actions={
            <Button loading={overview.isFetching} onClick={() => void overview.refetch()}>
              {t("common.retry")}
            </Button>
          }
        >
          {t(unavailable ? "mediaGen.unreached.text" : "mediaGen.off.text")}
        </EmptyState>
      ) : (
        overview.isError && <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      )}
      {(data || unavailable || setup) && (
        <div className={ready ? "media-layout" : undefined}>
          {ready && (
            <MediaForm
              key={data.local ? data.models.map((m) => m.id).join(",") : (arrival?.n ?? 0)}
              models={data.models}
              balance={data.balance}
              localOnly={data.local}
              onTopUp={data.canTopUp ? () => setBuying(true) : undefined}
              from={data.local ? undefined : (arrival ?? undefined)}
            />
          )}
          <MediaGallery models={data?.models ?? []} />
        </div>
      )}
      {data?.canTopUp && <TopupDialog open={buying} onOpenChange={setBuying} packs={data.packs} />}
    </div>
  );
}

/** A file's kind from what the browser says, or its name (a dropped file can come without a type). */
function kindOfFile(file: File): MediaRefKind | null {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (["jpg", "jpeg", "png", "webp"].includes(ext)) return "image";
  if (["mp4", "mov", "webm"].includes(ext)) return "video";
  if (["mp3", "wav", "m4a", "aac", "ogg"].includes(ext)) return "audio";
  return null;
}

const SINGLE: MediaFileTarget[] = ["firstFrame", "lastFrame", "video"];
const isSingle = (t: MediaFileTarget): t is "firstFrame" | "lastFrame" | "video" => SINGLE.includes(t);

/** The files with the ones on their way counted in, for the room a new drop finds. */
function withPending(files: MediaFileSet, pending: PendingFile[]): MediaFileSet {
  const next: MediaFileSet = {
    ...files,
    images: [...files.images],
    videos: [...files.videos],
    audios: [...files.audios],
  };
  for (const p of pending) {
    const stand: MediaRefFile = { token: p.id, kind: p.kind, name: p.name, url: "" };
    if (isSingle(p.target)) next[p.target] = stand;
    else next[p.target].push(stand);
  }
  return next;
}

function MediaForm({
  models,
  balance,
  localOnly,
  from,
  onTopUp,
}: {
  models: MediaModel[];
  balance: number;
  localOnly?: boolean;
  /** Opens the top-up, where the person may buy credits. */
  onTopUp?: () => void;
  /**
   * A Drive file brought from the chat ("Usar na Mídia") or the viewer: it goes in as the first reference. `make`: a
   * picture's same prompt again (`vary`), a change in words (`edit`), or a clip that starts on it (`video`).
   */
  from?: { id: string; kind: MediaGenKind; make?: MediaMake };
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const [kind, setKind] = useState<MediaGenKind>(
    from?.make === "video" ? "video" : (from?.kind ?? (models.some((m) => m.kind === "image") ? "image" : "video")),
  );
  const ofKind = models.filter((m) => m.kind === kind);
  const [modelId, setModelId] = useState<string | undefined>(undefined);
  const model = ofKind.find((m) => m.id === modelId) ?? ofKind[0];
  const [quality, setQuality] = useState<string | undefined>(undefined);
  const [aspect, setAspect] = useState<string | undefined>(undefined);
  const [seconds, setSeconds] = useState<string | undefined>(undefined);
  const [audio, setAudio] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [chosenMode, setMode] = useState<MediaInputMode>("text");
  const [stored, setFiles] = useState<MediaFileSet>(NO_MEDIA_FILES);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [over, setOver] = useState(false);
  const [library, setLibrary] = useState<MediaFileTarget | "refs" | null>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const upload = useUploadMediaRef(org.id);
  const fromDrive = useDriveMediaRef(org.id);
  // "Variar": the picture's own prompt, model and shape, the picture itself as the reference.
  const varied = useArtifact(org.id, from?.make === "vary" ? from.id : null).data?.generation;
  const variedOnce = useRef(false);
  useEffect(() => {
    if (!varied || variedOnce.current) return;
    variedOnce.current = true;
    setPrompt(varied.prompt);
    if (models.some((m) => m.id === varied.model && m.kind === "image")) setModelId(varied.model);
    if (varied.quality) setQuality(varied.quality);
    if (varied.aspect) setAspect(varied.aspect);
  }, [varied, models]);
  // Brought here to change it in words: the prompt waits for them.
  useEffect(() => {
    if (from?.make) promptRef.current?.focus();
  }, [from?.make]);
  const generate = useGenerateMedia(org.id);

  // A choice the new model doesn't have falls back to its own default.
  const q = model && quality && model.qualities.includes(quality) ? quality : model?.defaultQuality;
  const aspects = mediaAspects(model, q);
  // The Zim Studio's default: 16:9 for a video, square for an image, when the model offers it.
  const preferred = kind === "video" ? "16:9" : "1:1";
  const a = aspect && aspects.includes(aspect) ? aspect : aspects.includes(preferred) ? preferred : aspects[0];
  const durations = useMemo(() => {
    const d = model?.durations;
    if (!d) return [];
    if (d.fixed?.length) return d.fixed;
    return Array.from({ length: d.max - d.min + 1 }, (_, i) => d.min + i);
  }, [model]);
  const s =
    seconds && durations.includes(Number(seconds)) ? Number(seconds) : (model?.durations?.default ?? durations[0]);
  const withSound = model?.audio === "always" ? true : model?.audio === "none" ? false : audio;
  const modes = mediaModes(model, q);
  const mode: MediaInputMode = kind === "image" ? "references" : pickMediaMode(model, q, chosenMode);
  const spec = mediaModeSpec(model, q, mode);
  const files = fitMediaFiles(stored, spec);
  // An edit follows its clip: its length and shape are the clip's, so neither is asked (the Studio's rule).
  const clipDecides = mode === "edit";
  const missing = kind === "video" ? mediaMissing(spec, files) : null;
  const ask = {
    model: model?.id ?? "",
    quality: q,
    ...(clipDecides ? {} : { aspect: a }),
    ...(kind === "video" ? { ...(clipDecides ? {} : { seconds: s }), audio: withSound } : {}),
    ...mediaRequestFiles(files),
    // The service works the mode out by itself for a model that lists none.
    ...(kind === "video" && model && mediaNamesMode(model, q) ? { mode: mediaServiceMode(mode, model, q) } : {}),
  };
  const local = spec.video
    ? null
    : mediaPrice(model, { quality: q, seconds: s, audio: withSound, refs: ask.refs, videoRefs: ask.videoRefs });
  // What the catalog can't price is the service's: a reference video (it measures the clip), or reference pictures
  // an older catalog says nothing of. Asked as soon as the files are in.
  const needsQuote = Boolean(model && local === null && (ask.videoRefs?.length || ask.refs?.length) && !missing);
  const quote = useMediaQuote(org.id, ask, needsQuote);
  // Shown while something is still missing too, unless only the service can price it (a clip not sent yet).
  const price = needsQuote ? (quote.data ?? null) : local;
  const quoting = needsQuote && quote.isFetching;
  const short = price !== null && price > balance;
  const fmt = (n: number) => n.toLocaleString(i18n.language);
  const why = pending.length ? "uploading" : (missing ?? (prompt.trim() ? null : "prompt"));
  /** A model's line in the picker: new, what it's best at, its price at its defaults. */
  const modelLine = (m: MediaModel) => {
    const f = mediaModelFacts(m);
    const cost = !f.price
      ? null
      : f.seconds !== null
        ? t("mediaGen.modelPriceVideo", { price: fmt(f.price), seconds: f.seconds })
        : t("mediaGen.modelPriceImage", { price: fmt(f.price) });
    return [f.isNew ? t("mediaGen.isNew") : null, f.bestFor, cost].filter(Boolean).join(" · ") || undefined;
  };

  // What the drop and paste handlers read: the latest choice, files and uploads, set as they change.
  const now = useRef({ model, q, mode, spec, files, pending });
  now.current = { model, q, mode, spec, files, pending };

  /** Keeps only what the new choice takes, so a file the new model refuses never rides along unseen. */
  const choose = (next: MediaModel | undefined, nextQuality: string | undefined, wanted: MediaInputMode) => {
    const nextMode = next?.kind === "image" ? "references" : pickMediaMode(next, nextQuality, wanted);
    const nextSpec = mediaModeSpec(next, nextQuality, nextMode);
    setMode(nextMode);
    setFiles((f) => fitMediaFiles(f, nextSpec));
    now.current = { ...now.current, mode: nextMode, spec: nextSpec, files: fitMediaFiles(now.current.files, nextSpec) };
  };
  const chooseModel = (id: string) => {
    const next = ofKind.find((m) => m.id === id);
    setModelId(id);
    choose(next, next && quality && next.qualities.includes(quality) ? quality : next?.defaultQuality, mode);
  };
  const chooseQuality = (value: string) => {
    setQuality(value);
    choose(model, value, mode);
  };
  // The files stay: a picture goes from the references to the first frame and back, only what the new kind can't
  // take at all is left out.
  const switchKind = (next: MediaGenKind) => {
    const nextModel = models.find((m) => m.kind === next);
    const nextQuality = nextModel?.defaultQuality;
    const { files: held } = now.current;
    const pictures = held.images.length > 0 || Boolean(held.firstFrame || held.lastFrame);
    setKind(next);
    setModelId(undefined);
    choose(nextModel, nextQuality, (pictures && mediaModeFor(nextModel, nextQuality, "image")) || "text");
  };

  const place = (target: MediaFileTarget, item: MediaRefFile) =>
    setFiles((f) => (isSingle(target) ? { ...f, [target]: item } : { ...f, [target]: [...f[target], item] }));

  /**
   * Sends one file and puts it where it goes, showing it there on its way. Files sent together upload at once but
   * land in the order they were picked: each waits for the one before it (`after`).
   */
  const send = async (
    target: MediaFileTarget,
    kindWanted: MediaRefKind,
    name: string,
    go: () => Promise<MediaRef>,
    url: () => string,
    after: Promise<unknown> = Promise.resolve(),
  ) => {
    const id = crypto.randomUUID();
    const entry: PendingFile = { id, target, kind: kindWanted, name };
    now.current = { ...now.current, pending: [...now.current.pending, entry] };
    setPending((p) => [...p, entry]);
    const job = go();
    // Its own failure is told below: the chain only waits for its turn.
    job.catch(() => {});
    try {
      await after.catch(() => {});
      const ref = await job;
      if (ref.kind !== kindWanted) {
        toast.show(t("mediaGen.wrongKind", { name }));
        return;
      }
      place(target, {
        token: ref.ref,
        kind: ref.kind,
        name,
        url: url(),
        ...(ref.seconds !== undefined ? { seconds: ref.seconds } : {}),
      });
    } catch (error) {
      toast.show(errorText(t, error, i18n.language));
    } finally {
      now.current = { ...now.current, pending: now.current.pending.filter((p) => p.id !== id) };
      setPending((p) => p.filter((x) => x.id !== id));
    }
  };

  /**
   * Files from a slot (`target`), the picker, a drop on the form or a paste. Without a target each goes where its
   * kind goes in the mode as it is; a file the mode takes nothing of switches to the mode that does (a picture
   * dropped on "Vídeo por prompt" opens "Primeiro quadro").
   */
  const addFiles = (list: File[], target?: MediaFileTarget) => {
    let { spec: at } = now.current;
    const { model: m, q: mq } = now.current;
    const kinds = list.map(kindOfFile);
    const takes = (sp: MediaModeSpec, k: MediaRefKind) =>
      k === "image" ? sp.firstFrame || sp.images > 0 : k === "video" ? sp.video || sp.videos > 0 : sp.audios > 0;
    const firstKind = kinds.find((k): k is MediaRefKind => k !== null);
    if (!target && firstKind && m?.kind === "video" && !takes(at, firstKind)) {
      const next = mediaModeFor(m, mq, firstKind);
      if (next) {
        choose(m, mq, next);
        at = now.current.spec;
      }
    }
    let room = withPending(now.current.files, now.current.pending);
    let before: Promise<unknown> = Promise.resolve();
    list.forEach((file, i) => {
      const k = kinds[i];
      if (!k) {
        toast.show(t("mediaGen.wrongKind", { name: file.name }));
        return;
      }
      if (target && MEDIA_TARGET_KIND[target] !== k) {
        toast.show(t("mediaGen.wrongKind", { name: file.name }));
        return;
      }
      const where =
        target && (isSingle(target) || room[target].length < at[target])
          ? target
          : target
            ? null
            : mediaDropTarget(at, room, k);
      if (!where) {
        toast.show(t("mediaGen.noRoom", { name: file.name }));
        return;
      }
      if (file.size > MEDIA_REF_LIMITS[k]) {
        toast.show(t("mediaGen.tooLarge", { name: file.name, size: MEDIA_REF_LIMITS[k] / (1024 * 1024) }));
        return;
      }
      const stand: MediaRefFile = { token: `pending-${i}`, kind: k, name: file.name, url: "" };
      room = isSingle(where) ? { ...room, [where]: stand } : { ...room, [where]: [...room[where], stand] };
      before = send(
        where,
        k,
        file.name,
        () => upload.mutateAsync(file),
        () => URL.createObjectURL(file),
        before,
      );
    });
  };
  const add = useRef(addFiles);
  add.current = addFiles;

  // Ctrl/Cmd+V with a picture (or a clip, a sound) anywhere on the page puts it where it goes.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const list = Array.from(e.clipboardData?.files ?? []).filter((f) => kindOfFile(f) !== null);
      if (!list.length) return;
      e.preventDefault();
      add.current(list);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  /** A generation from the library: the server sends its Drive file to the service. */
  const pickFromLibrary = (g: MediaGenerationView & { artifactId: string }) => {
    const target = library;
    setLibrary(null);
    const k: MediaRefKind = g.kind;
    const { spec: at } = now.current;
    const room = withPending(now.current.files, now.current.pending);
    const where = target && target !== "refs" ? target : mediaDropTarget(at, room, k);
    if (!where) {
      toast.show(t("mediaGen.noRoom", { name: g.prompt }));
      return;
    }
    const name = fileTitleOf(g);
    void send(
      where,
      k,
      name,
      () => fromDrive.mutateAsync(g.artifactId),
      () => api.artifacts.fileUrl(org.id, g.artifactId),
    );
  };
  // "Usar na Mídia" from a reply: the file goes where its kind goes, once, and leaves the address.
  const navigate = useNavigate();
  const brought = useRef(false);
  // Once, on arrival: what the form holds after that is the person's, so only the arrival is a dependency.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per arrival
  useEffect(() => {
    if (!from || brought.current) return;
    brought.current = true;
    const { model: m, q: mq } = now.current;
    // A clip lands in a mode that takes one ("Vídeo por texto" takes nothing), as a dropped one does.
    if (m?.kind === "video" && !mediaDropTarget(now.current.spec, now.current.files, from.kind)) {
      const next = mediaModeFor(m, mq, from.kind);
      if (next) choose(m, mq, next);
    }
    const where = mediaDropTarget(now.current.spec, now.current.files, from.kind);
    void navigate({ to: "/org/$orgId/media", params: { orgId: org.id }, search: {}, replace: true });
    if (!where) return;
    void send(
      where,
      from.kind,
      t(from.kind === "image" ? "mediaGen.image" : "mediaGen.video"),
      () => fromDrive.mutateAsync(from.id),
      () => api.artifacts.fileUrl(org.id, from.id),
    );
  }, [from]);
  const libraryKinds: MediaRefKind[] =
    library === null
      ? []
      : library === "refs"
        ? (["image", "video"] as const).filter((k) => (k === "image" ? spec.images : spec.videos) > 0)
        : [MEDIA_TARGET_KIND[library]];

  const remove = (target: MediaFileTarget, token: string) =>
    setFiles((f) =>
      isSingle(target) ? { ...f, [target]: undefined } : { ...f, [target]: f[target].filter((x) => x.token !== token) },
    );
  const swap = () => setFiles((f) => ({ ...f, firstFrame: f.lastFrame, lastFrame: f.firstFrame }));
  const reorder = (target: "images" | "videos" | "audios", from: string, to: string) =>
    setFiles((f) => {
      const items = [...f[target]];
      const i = items.findIndex((x) => x.token === from);
      const j = items.findIndex((x) => x.token === to);
      if (i < 0 || j < 0) return f;
      const [moved] = items.splice(i, 1);
      if (moved) items.splice(j, 0, moved);
      return { ...f, [target]: items };
    });

  const submit = () => {
    if (!model || why) return;
    generate.mutate(
      { ...ask, model: model.id, prompt: prompt.trim(), clientId: crypto.randomUUID() },
      {
        onSuccess: (r) =>
          toast.show(
            r.generation.status === "failed"
              ? t("mediaGen.failed")
              : t(kind === "image" ? "mediaGen.startedImage" : "mediaGen.startedVideo"),
          ),
        onError: (error) => toast.show(errorText(t, error, i18n.language)),
      },
    );
  };

  return (
    <section
      className="ac-card media-form"
      aria-label={t("mediaGen.form")}
      // The whole form takes a dropped file; each slot inside takes one for itself first.
      onDragOver={(e) => {
        if (localOnly || !dragHasFiles(e)) return;
        e.preventDefault();
        if (!over) setOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setOver(false);
      }}
      onDrop={(e) => {
        if (localOnly || !dragHasFiles(e)) return;
        e.preventDefault();
        setOver(false);
        addFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {models.some((m) => m.kind !== kind) && (
        <Segmented
          block
          label={t("mediaGen.kind")}
          value={kind}
          onValueChange={switchKind}
          options={[
            { value: "image", label: t("mediaGen.image") },
            { value: "video", label: t("mediaGen.video") },
          ]}
        />
      )}
      <FormStack>
        <Field label={t("mediaGen.model")}>
          <Select
            value={model?.id}
            onValueChange={chooseModel}
            options={ofKind.map((m) => ({
              value: m.id,
              label: m.label,
              // No empty slot before a name whose maker has no mark.
              ...(modelBrand(m.brand, m.id, m.label)
                ? { leading: <ModelMark id={m.id} label={m.label} brand={m.brand} /> }
                : {}),
              // The Zim Studio's picker: what each is best at and what it costs, read while comparing, the whole note
              // behind its ⓘ.
              description: modelLine(m),
              ...(m.description ? { hint: m.description } : {}),
            }))}
          />
        </Field>
        {!localOnly && (
          <MediaInput
            kind={kind}
            modes={modes}
            mode={mode}
            spec={spec}
            refsSpec={mediaModeSpec(model, q, "references")}
            modeWords={(m) => mediaModeWords(model, q, m, i18n.language)}
            files={files}
            pending={pending}
            aspect={a}
            over={over}
            onMode={(next) => choose(model, q, next)}
            onFiles={addFiles}
            onRemove={remove}
            onSwap={swap}
            onReorder={reorder}
            onLibrary={setLibrary}
          />
        )}
        <Field
          label={t("mediaGen.prompt")}
          labelAside={
            <span className="media-form__count">
              {t("mediaGen.ofMax", { n: fmt(Array.from(prompt).length), max: fmt(PROMPT_MAX) })}
            </span>
          }
        >
          <Textarea
            ref={promptRef}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={4}
            maxLength={PROMPT_MAX}
            placeholder={t("mediaGen.promptExample")}
          />
        </Field>
        <div className="media-form__row">
          <Field label={t("mediaGen.quality")}>
            <Select
              value={q}
              onValueChange={chooseQuality}
              options={(model?.qualities ?? []).map((v) => ({ value: v, label: v }))}
            />
          </Field>
          {!clipDecides && (
            <Field label={t("mediaGen.aspect")}>
              <Select
                value={a}
                onValueChange={setAspect}
                options={aspects.map((v) => ({ value: v, label: v, leading: <AspectShape ratio={v} /> }))}
              />
            </Field>
          )}
          {kind === "video" && !clipDecides && (
            <Field label={t("mediaGen.seconds")}>
              <Select
                value={String(s)}
                onValueChange={setSeconds}
                options={durations.map((d) => ({ value: String(d), label: t("mediaGen.secondsValue", { count: d }) }))}
              />
            </Field>
          )}
        </div>
        {kind === "video" && model?.audio === "optional" && (
          <div className="media-form__switch">
            <span id="media-audio">{t("mediaGen.audio")}</span>
            <Switch checked={audio} onCheckedChange={setAudio} aria-label={t("mediaGen.audio")} />
          </div>
        )}
      </FormStack>
      <div className="media-form__foot">
        {/* What stops Gerar, with what fixes it: the prompt's field, or the top-up. */}
        {(why || short) && (
          <div className="media-form__why ac-actline">
            <span>
              {why
                ? t(`mediaGen.missing.${why}`)
                : t("mediaGen.short", { price: fmt(price ?? 0), balance: fmt(balance) })}
            </span>
            {!why && onTopUp ? (
              <Button size="sm" icon="plus" onClick={onTopUp}>
                {t("mediaGen.topup.button")}
              </Button>
            ) : why === "prompt" ? (
              <div className="ac-acts">
                <Button size="sm" variant="ghost" onClick={() => promptRef.current?.focus()}>
                  {t("mediaGen.writePrompt")}
                </Button>
              </div>
            ) : null}
          </div>
        )}
        <div className="media-form__go">
          <span className="media-form__price">
            {quoting
              ? t("mediaGen.quoting")
              : needsQuote && quote.isError
                ? t("mediaGen.quoteFailed")
                : price !== null && price > 0 && !short
                  ? t("mediaGen.leaves", { balance: fmt(balance), left: fmt(balance - price) })
                  : ""}
          </span>
          <Button
            variant="primary"
            icon="bolt"
            disabled={!model || why !== null || short || quoting || generate.isPending}
            onClick={submit}
          >
            {generate.isPending
              ? t("mediaGen.generating")
              : price !== null && price > 0 && !quoting
                ? t("mediaGen.generateFor", { price: fmt(price) })
                : t("mediaGen.generate")}
          </Button>
        </div>
      </div>
      <MediaLibrary
        open={library !== null}
        onOpenChange={(open) => !open && setLibrary(null)}
        kinds={libraryKinds}
        onPick={pickFromLibrary}
      />
    </section>
  );
}

/** The service's limit on a prompt (`MAX_PROMPT` in Zim Mídia's catalog). */
const PROMPT_MAX = 4000;

/**
 * An aspect drawn as its shape beside the numbers, as the Zim Studio's picker does: the longer side fills the box, so
 * 21:9 reads wider than 16:9 before it's read.
 */
function AspectShape({ ratio }: { ratio: string }) {
  const [w, h] = ratio.split(":").map(Number);
  if (!w || !h) return null;
  const scale = 13 / Math.max(w, h);
  return (
    <svg className="media-aspect" viewBox="0 0 14 14" aria-hidden="true">
      <rect
        x={(14 - w * scale) / 2}
        y={(14 - h * scale) / 2}
        width={w * scale}
        height={h * scale}
        rx={1.5}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.25}
      />
    </svg>
  );
}

/** A generation's name as a reference: its prompt, whole (the caption wraps it). */
function fileTitleOf(g: MediaGenerationView): string {
  return g.prompt.replace(/\s+/g, " ").trim() || g.id;
}

type GalleryKind = "all" | MediaGenKind;

/**
 * What was made, the Zim Studio's gallery: one size of tile for every state (ready, on its way, failed), grouped by
 * day, newest first, with who sees it and which kind on the toolbar.
 */
function MediaGallery({ models }: { models: MediaModel[] }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const [scope, setScope] = useState<"mine" | "all">(models.length ? "mine" : "all");
  const [shown, setShown] = useState<GalleryKind>("all");
  const list = useMediaGenerations(org.id, scope === "mine");
  if (!models.length && scope === "all" && list.data?.length === 0) return null;
  const items = (list.data ?? []).filter((g) => shown === "all" || g.kind === shown);
  const days: { label: string; items: MediaGenerationView[] }[] = [];
  for (const g of items) {
    const label = dayLabel(t, i18n.language, g.createdAt);
    const last = days.at(-1);
    if (last?.label === label) last.items.push(g);
    else days.push({ label, items: [g] });
  }
  // A picture opens among the pictures shown, in their order, to move through them.
  const pictures = items.flatMap((g) =>
    g.kind === "image" && g.status === "succeeded" && g.artifactId ? [{ id: g.artifactId }] : [],
  );
  return (
    <section className="media-gallery" aria-label={t("mediaGen.gallery")}>
      <div className="media-gallery__bar">
        <Segmented
          label={t("mediaGen.gallery")}
          value={scope}
          onValueChange={setScope}
          options={[
            { value: "mine", label: t("mediaGen.mine") },
            { value: "all", label: t("mediaGen.all") },
          ]}
        />
        <Segmented
          label={t("mediaGen.kind")}
          value={shown}
          onValueChange={setShown}
          options={[
            { value: "all", label: t("mediaGen.shownAll") },
            { value: "image", label: t("mediaGen.images") },
            { value: "video", label: t("mediaGen.videos") },
          ]}
        />
      </div>
      {list.isLoading && <LoadingCards count={2} />}
      {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
      {list.data && items.length === 0 && (
        <EmptyState icon="image" title={t("mediaGen.empty.title")}>
          {models.length > 0 && t("mediaGen.empty.text")}
        </EmptyState>
      )}
      {days.length > 0 && (
        <div className="ac-groups">
          {days.map((day) => (
            <section key={day.label} className="media-day" aria-label={day.label}>
              <GroupHeading title={day.label} count={day.items.length} level={3} />
              <ul className="media-grid">
                {day.items.map((g) => (
                  <GenerationItem key={g.id} g={g} model={models.find((m) => m.id === g.model)} pictures={pictures} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

/** "0:42", "3:05": how long a generation has been on its way, said again every second. */
function useElapsed(since: string, on: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [on]);
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The service's refusal in the reader's words: its own text is English and carries a request id nobody reads. */
const refusedByService = (error: string | null) => Boolean(error && /refus|policy|violat|moderat|safety/i.test(error));

/** One generation: its tile (the picture, the clip, or where it stands) and what it was asked, under it. */
function GenerationItem({
  g,
  model,
  pictures,
}: {
  g: MediaGenerationView;
  model: MediaModel | undefined;
  /** The pictures shown, a picture opening among them. */
  pictures: ViewerItem[];
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const viewer = useArtifactViewer();
  const again = useGenerateMedia(org.id);
  const [gone, setGone] = useState(false);
  const elapsed = useElapsed(g.createdAt, g.status === "running");
  const ratio = g.options.aspect?.replace(":", " / ") ?? "1 / 1";
  const facts = [
    g.options.quality,
    g.kind === "video" && g.options.seconds ? t("mediaGen.secondsValue", { count: g.options.seconds }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const retry = () =>
    again.mutate(
      { model: g.model, prompt: g.prompt, ...g.options, clientId: crypto.randomUUID() },
      {
        onSuccess: () => toast.show(t(g.kind === "image" ? "mediaGen.startedImage" : "mediaGen.startedVideo")),
        onError: (error) => toast.show(errorText(t, error, i18n.language)),
      },
    );
  const url = g.artifactId ? api.artifacts.fileUrl(org.id, g.artifactId) : null;
  return (
    <li className="media-item">
      {g.status === "succeeded" && g.artifactId && url && !gone ? (
        <Tip button look="ac-msg__tip media-tip" tip={g.prompt}>
          <button
            type="button"
            className="media-tile media-tile--ready"
            style={{ "--tile-ratio": ratio } as React.CSSProperties}
            aria-label={t("mediaGen.open", { name: fileTitleOf(g) })}
            onClick={() =>
              g.artifactId &&
              viewer.open(g.artifactId, undefined, g.kind === "image" && pictures.length > 1 ? pictures : undefined, {
                details: true,
              })
            }
          >
            {g.kind === "image" ? (
              <img src={url} alt="" loading="lazy" onError={() => setGone(true)} />
            ) : (
              <video
                src={`${url}#t=0.1`}
                muted
                playsInline
                preload="metadata"
                tabIndex={-1}
                onError={() => setGone(true)}
              />
            )}
            {g.kind === "video" && (
              <span className="media-tile__badge" aria-hidden="true">
                <Icon name="video" size={16} />
                {g.options.seconds ? t("mediaGen.secondsValue", { count: g.options.seconds }) : null}
              </span>
            )}
          </button>
        </Tip>
      ) : (
        <div
          className={`media-tile media-tile--${gone ? "gone" : g.status}`}
          style={{ "--tile-ratio": ratio } as React.CSSProperties}
          role="status"
        >
          {g.status === "running" ? (
            <>
              <Spinner size={20} />
              <span className="media-tile__title">
                {t(g.kind === "video" ? "mediaGen.runningVideo" : "mediaGen.runningImage")}
              </span>
              <span className="media-tile__time">{elapsed}</span>
            </>
          ) : g.status === "failed" ? (
            <>
              <Icon name="alert" size={20} />
              <span className="media-tile__title">
                {t(refusedByService(g.error) ? "mediaGen.refused" : "mediaGen.failedTitle")}
              </span>
              {g.credits > 0 && <span className="media-tile__line">{t("mediaGen.creditsBack")}</span>}
              {model && (
                <Button size="sm" icon="refresh" loading={again.isPending} onClick={retry}>
                  {t("common.retry")}
                </Button>
              )}
            </>
          ) : (
            <>
              <Icon name="trash" size={20} />
              <span className="media-tile__line">{t("mediaGen.fileGone")}</span>
            </>
          )}
        </div>
      )}
      <p className="media-item__prompt">{g.prompt}</p>
      <p className="media-item__facts ac-iconline">
        <ModelMark id={g.model} label={model?.label ?? ""} brand={model?.brand} />
        <span>{[model?.label, facts].filter(Boolean).join(" · ")}</span>
      </p>
    </li>
  );
}

/** The Mídia page's top-up: the shared pack picker in a dialog, back to this page from the checkout. */
function TopupDialog({
  open,
  onOpenChange,
  packs,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packs: { id: string; brl: number; credits: number; highlight?: boolean }[];
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("mediaGen.topup.title")}
      closeLabel={t("common.close")}
      description={t("mediaGen.topup.text")}
    >
      <DialogBody>
        <PackPicker packs={packs} autoFocus onStarted={() => onOpenChange(false)} />
        <PackTrust />
      </DialogBody>
      <DialogFooter>
        <span className="wallet-pay small muted">{t("wallet.packs.pay")}</span>
        <Button variant="default" onClick={() => onOpenChange(false)}>
          {t("common.cancel")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
