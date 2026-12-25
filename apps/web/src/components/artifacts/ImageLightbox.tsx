import type { ArtifactDetail } from "@talos/client";
import { useMediaOverview } from "@talos/client";
import { formatBytes } from "@talos/client/lib/files";
import { keepWhole, relativeTime } from "@talos/client/lib/format";
import { Button, cx, Dialog } from "@talos/ui";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode, Ref, RefObject } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { usePaidMediaOn } from "@/components/sidebar-setup-hooks";
import { useMatchMedia } from "@/hooks/useMatchMedia";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { ModelMark } from "@/pages/media/ModelMark";
import { useAuthorName, type ViewerItem } from "./ArtifactViewer";
import "./lightbox.css";

/** Where the details stop standing beside the picture and rise from the foot as a sheet. */
const SHEET_QUERY = "(max-width: 760px)";

/** What Mídia makes of this picture: the same prompt again, a change asked in words, or a clip that starts on it. */
export type MediaMake = "vary" | "edit" | "video";

/**
 * A picture or a clip opened by itself, as a gallery shows it: the file whole on a ground made of its own colours,
 * who made it and when on top, a glass bar under it (Variar, Editar, Virar vídeo, ⓘ, Enviar, Baixar) and the other
 * pictures of its message or of Mídia as a strip. Nothing appears over the picture by itself: its zoom and lens wait
 * for the person (`ImageZoom`). ⓘ puts the details beside it (what was asked, the model, the format, the cost), from
 * the start where `details` asks, and as a sheet from the foot on a phone.
 */
export function ImageLightbox({
  artifact: a,
  picture,
  video,
  content,
  preload,
  set,
  at,
  details: startWithDetails,
  versions,
  notes,
  more,
  dialogs,
  viewerRef,
  moved,
  prevRef,
  nextRef,
  onMove,
  onJump,
  onDownload,
  onShare,
  onClose,
}: {
  artifact: ArtifactDetail;
  /** A light copy of the picture for its ground and the strip's tile; a clip has none. */
  picture: string | null;
  video: boolean;
  content: ReactNode;
  preload: ReactNode;
  set: ViewerItem[] | undefined;
  at: number;
  details: boolean;
  /** The file's versions, shown in the details when it has a history. */
  versions: ReactNode;
  /** A line over the picture: an older version shown. */
  notes: ReactNode;
  more: ReactNode;
  dialogs: ReactNode;
  viewerRef: Ref<HTMLDivElement>;
  moved: "prev" | "next" | null;
  prevRef: RefObject<HTMLButtonElement | null>;
  nextRef: RefObject<HTMLButtonElement | null>;
  onMove: (dir: 1 | -1) => void;
  /** Straight to one of the set (a tile of the strip). */
  onJump: (item: ViewerItem) => void;
  onDownload: () => void;
  onShare: (() => void) | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const navigate = useNavigate();
  const authorName = useAuthorName();
  const mediaOn = usePaidMediaOn();
  const sheet = useMatchMedia(SHEET_QUERY);
  const [infoOpen, setInfoOpen] = useState(startWithDetails && !sheet);
  const g = a.generation ?? null;
  // The catalog only for the model's name: asked only for a file a generation made.
  const models = useMediaOverview(org.id, Boolean(g)).data?.models;
  const modelName = g ? (models?.find((m) => m.id === g.model)?.label ?? null) : null;
  const prev = at > 0 ? set?.[at - 1] : undefined;
  const next = at >= 0 ? set?.[at + 1] : undefined;
  const place = set && at >= 0 ? t("files.nav.place", { index: at + 1, count: set.length }) : null;
  const author = a.createdBy;
  const name = authorName(author);
  // Mídia takes a picture as the next one's start: the same prompt again, a change in words, or a clip.
  const make = (what: MediaMake) => {
    onClose();
    void navigate({
      to: "/org/$orgId/media",
      params: { orgId: org.id },
      search: { ref: a.id, refKind: video ? "video" : "image", make: what },
    });
  };
  const copyPrompt = () => g && void copyText(g.prompt, () => toast.show(t("mediaGen.viewerPromptCopied")));
  const facts: { k: string; v: ReactNode }[] = g
    ? [
        {
          k: t("mediaGen.viewerModel"),
          v: modelName && (
            <span className="lightbox__model ac-iconline">
              <ModelMark id={g.model} label={modelName} />
              {modelName}
            </span>
          ),
        },
        { k: t("mediaGen.viewerFormat"), v: [g.aspect, g.quality].filter(Boolean).join(" · ") },
        { k: t("mediaGen.viewerLength"), v: g.seconds ? t("mediaGen.secondsValue", { count: g.seconds }) : null },
        {
          k: t("mediaGen.viewerCost"),
          v: t("mediaGen.credits", { count: g.credits, formatted: g.credits.toLocaleString(i18n.language) }),
        },
      ]
    : [];
  const shownFacts = facts.filter((f) => f.v !== null && f.v !== "");

  return (
    <Dialog
      open
      bare
      onOpenChange={(o) => !o && onClose()}
      title={a.title}
      closeLabel={t("artifacts.close")}
      className="lightbox"
    >
      {/* A gallery's dark room in either theme: a picture's colours read true on it. */}
      <div className={cx("lightbox__frame", infoOpen && "lightbox__frame--info")} data-theme="dark">
        {picture && (
          <div className="lightbox__ground" aria-hidden="true" style={{ backgroundImage: `url("${picture}")` }} />
        )}
        <div className="lightbox__main">
          <header className="lightbox__top">
            <span className="lightbox__who ac-iconline">
              <ActorAvatar actor={author} name={name} size="xs" />
              <span className="lightbox__byline">
                <span className="lightbox__name">{name}</span>{" "}
                <span className="lightbox__when">
                  {[
                    keepWhole(relativeTime(t, i18n.language, a.updatedAt)),
                    a.content.kind === "file" ? keepWhole(formatBytes(i18n.language, a.content.size)) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </span>
            {place && (
              <span className="lightbox__place tabular" aria-live="polite">
                {place}
              </span>
            )}
            <Button
              className="lightbox__close"
              variant="ghost"
              iconOnly
              icon="close"
              aria-label={t("artifacts.close")}
              title={t("artifacts.close")}
              onClick={onClose}
            />
          </header>
          <div ref={viewerRef} className="lightbox__stage" data-moved={moved ?? undefined}>
            {notes}
            {prev && (
              <Button
                ref={prevRef}
                className="lightbox__nav lightbox__nav--prev"
                iconOnly
                icon="chevronLeft"
                aria-label={t("files.nav.previous")}
                title={t("files.nav.previous")}
                onClick={() => onMove(-1)}
              />
            )}
            {content}
            {next && (
              <Button
                ref={nextRef}
                className="lightbox__nav lightbox__nav--next"
                iconOnly
                icon="chevronRight"
                aria-label={t("files.nav.next")}
                title={t("files.nav.next")}
                onClick={() => onMove(1)}
              />
            )}
            {preload}
          </div>
          <footer className="lightbox__foot">
            <div className="lightbox__bar ac-acts" role="toolbar" aria-label={t("mediaGen.viewerActions")}>
              {mediaOn && !video && (
                <>
                  {g && <Bar icon="shuffle" label={t("mediaGen.viewerVary")} onClick={() => make("vary")} />}
                  <Bar icon="edit" label={t("mediaGen.viewerEdit")} onClick={() => make("edit")} />
                  <Bar icon="video" label={t("mediaGen.viewerToVideo")} onClick={() => make("video")} />
                </>
              )}
              {mediaOn && video && g && (
                <Bar icon="sparkle" label={t("mediaGen.useInMedia")} onClick={() => make("edit")} />
              )}
              {onShare && (
                <Button
                  size="sm"
                  variant="ghost"
                  iconOnly
                  icon="personAdd"
                  aria-label={t("share.button")}
                  title={t("share.button")}
                  onClick={onShare}
                />
              )}
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon="info"
                aria-label={t("mediaGen.viewerDetails")}
                title={t("mediaGen.viewerDetails")}
                aria-pressed={infoOpen}
                onClick={() => setInfoOpen(!infoOpen)}
              />
              {more}
              {!sheet && (
                <Button size="sm" variant="primary" icon="download" onClick={onDownload}>
                  {t("artifacts.download")}
                </Button>
              )}
            </div>
            {sheet && (
              <Button className="lightbox__download" variant="primary" icon="download" onClick={onDownload}>
                {t("artifacts.download")}
              </Button>
            )}
            {set && set.length > 1 && (
              <ol className="lightbox__strip" aria-label={t("mediaGen.viewerStrip")}>
                {set.map((item, i) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="lightbox__thumb"
                      aria-current={i === at ? "true" : undefined}
                      aria-label={t("files.nav.place", { index: i + 1, count: set.length })}
                      onClick={() => i !== at && onJump(item)}
                    >
                      <img
                        src={api.artifacts.pictureUrl(org.id, item.id, {
                          size: "thumb",
                          ...(item.version ? { version: item.version } : {}),
                        })}
                        alt=""
                        loading="lazy"
                        draggable={false}
                      />
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </footer>
        </div>
        {infoOpen && (
          <aside className="lightbox__info" aria-label={t("mediaGen.viewerDetails")}>
            {sheet && <span className="lightbox__grab" aria-hidden="true" />}
            <div className="lightbox__infohead">
              <h2 className="lightbox__title">{a.title}</h2>
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon="close"
                aria-label={t("mediaGen.viewerHideDetails")}
                title={t("mediaGen.viewerHideDetails")}
                onClick={() => setInfoOpen(false)}
              />
            </div>
            {g && (
              <section className="lightbox__section">
                <div className="lightbox__label ac-actline">
                  <h3 className="ac-eyebrow">{t("mediaGen.viewerPrompt")}</h3>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="copy"
                    aria-label={t("mediaGen.viewerCopyPrompt")}
                    title={t("mediaGen.viewerCopyPrompt")}
                    onClick={copyPrompt}
                  />
                </div>
                <p className="lightbox__prompt">{g.prompt}</p>
              </section>
            )}
            {shownFacts.length > 0 && (
              <section className="lightbox__section">
                <h3 className="ac-eyebrow">{t("mediaGen.viewerDetails")}</h3>
                <dl className="lightbox__facts">
                  {shownFacts.map((f) => (
                    <div key={f.k}>
                      <dt>{f.k}</dt>
                      <dd>{f.v}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            {!g && <p className="small muted">{t("mediaGen.viewerNotGenerated")}</p>}
            {versions}
          </aside>
        )}
      </div>
      {dialogs}
    </Dialog>
  );
}

/** One of the bar's actions: its words beside the icon where there is room, the icon alone (its words its name) on a phone. */
function Bar({
  icon,
  label,
  onClick,
}: {
  icon: "shuffle" | "edit" | "video" | "sparkle";
  label: string;
  onClick: () => void;
}) {
  return (
    <Button size="sm" variant="ghost" icon={icon} className="lightbox__act" title={label} onClick={onClick}>
      <span className="lightbox__actlabel">{label}</span>
    </Button>
  );
}
