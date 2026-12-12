import { usePortalOverview, useTasksUnread, useVideoReviews, useWhatsApp } from "@talos/client";
import { type PLACE_PATHS, PLACES, type Place, placeOfPath } from "@talos/client/lib/places";
import { portalTotals } from "@talos/client/lib/portal";
import { labShape } from "@talos/client/lib/simple-mode";
import { badgeCount } from "@talos/client/lib/unread";
import { whatsappShown, whatsappWaiting } from "@talos/client/lib/whatsapp-shown";
import { Icon, type IconName } from "@talos/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useNavDrawer } from "./NavDrawer";
import { useOrg } from "./org-context";
import { useHiddenTools, usePortalOn } from "./sidebar-setup-hooks";
import { WhatsAppMark } from "./whatsapp/WhatsAppMark";

type NavPlace = Place | "issues" | "whatsapp";

const LAB_PLACES: readonly NavPlace[] = ["conversations", "portal", "issues", "review", "tools"];

const PLACE_ICONS: Record<NavPlace, IconName> = {
  conversations: "message",
  portal: "approve",
  decisions: "decide",
  issues: "issues",
  review: "video",
  tools: "tiles",
  whatsapp: "phone",
};

/** Where each place's link goes (the router's own paths). */
const PLACE_TO = {
  conversations: "/org/$orgId/conversations",
  portal: "/org/$orgId/portal",
  decisions: "/org/$orgId/waiting",
  issues: "/org/$orgId/issues",
  review: "/org/$orgId/review",
  tools: "/org/$orgId/tools",
  whatsapp: "/org/$orgId/whatsapp",
} as const satisfies Record<NavPlace, `/org/$orgId${(typeof PLACE_PATHS)[Place] | "/issues" | "/whatsapp"}`>;

/**
 * The five places at the top of the desktop sidebar (docs/adr/doug-0055-redesign-vidro.md): Conversas, Portal,
 * Decisões, Revisão and Ferramentas. WhatsApp joins them before Ferramentas where the person has it, as on the lab's
 * rail (issue #440: in Modo Dev it was only a tile of Ferramentas, two clicks away).
 */
export function PlacesNav({ waiting }: { waiting: number }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lab = labShape(org);
  const rawHere = placeOfPath(pathname);
  const isIssues = /^\/org\/[^/]+\/issues(?:\/|$)/.test(pathname);
  const portalOn = usePortalOn();
  const hidden = useHiddenTools();
  const whatsapp = useWhatsApp(org.id).data;
  const whatsappHere = whatsappShown(whatsapp) && !hidden.includes("whatsapp");
  const whatsappCount = whatsappWaiting(whatsapp);
  const onWhatsApp = whatsappHere && /^\/org\/[^/]+\/whatsapp(?:\/|$)/.test(pathname);
  const placeHere = lab ? (isIssues ? "issues" : rawHere === "decisions" ? "review" : rawHere) : rawHere;
  const here: NavPlace | null = onWhatsApp ? "whatsapp" : placeHere;
  const overview = usePortalOverview(org.id, portalOn && !hidden.includes("portal"));
  const reviews = useVideoReviews(org.id);
  const portalWaits = (() => {
    const counts = portalTotals(overview.data?.clients ?? []).counts;
    return counts.adjusting + counts.approved > 0;
  })();
  const reviewsWaiting = (reviews.data ?? []).filter((r) => r.status === "in_review").length;
  const reviewTotal = reviewsWaiting + waiting;
  const reviewAria = [
    reviewsWaiting > 0 ? t("lab.review.waitingMaterials", { count: reviewsWaiting }) : "",
    waiting > 0 ? t("lab.review.waitingDecisions", { count: waiting }) : "",
  ]
    .filter(Boolean)
    .join(", ");
  // Tarefas is a tile of Ferramentas: a mention of me in a task's conversation counts on Ferramentas (red, as on a
  // channel), a reply I haven't read makes it bold (ADR 0145).
  const tasks = useTasksUnread(org.id);
  const places: readonly NavPlace[] = lab ? LAB_PLACES : PLACES;
  // WhatsApp just before Ferramentas, which holds every other tool.
  const source: readonly NavPlace[] = whatsappHere
    ? places.flatMap((p) => (p === "tools" ? (["whatsapp", "tools"] as const) : [p]))
    : places;
  const shown = source.filter(
    (p) =>
      (p !== "portal" || !hidden.includes("portal")) &&
      (p !== "issues" || !hidden.includes("issues")) &&
      (p !== "review" || (!hidden.includes("review") && (reviews.isSuccess || (lab && waiting > 0)))),
  );
  const label = (p: NavPlace) =>
    p === "issues" ? t("shell.issues") : p === "whatsapp" ? "WhatsApp" : t(`places.${p}`);
  const onHome = pathname.replace(/\/$/, "") === `/org/${org.id}/home`;
  const mark = (p: NavPlace) =>
    p === "tools" && tasks.mentions > 0 ? (
      <span
        className="places__count places__count--mention"
        role="img"
        aria-label={t("shell.unreadMentions", { count: tasks.mentions })}
      >
        {badgeCount(tasks.mentions)}
      </span>
    ) : p === "whatsapp" && whatsappCount > 0 ? (
      // The link says it ("WhatsApp · 3"), as on the lab's rail.
      <span className="places__count" aria-hidden="true">
        {badgeCount(whatsappCount)}
      </span>
    ) : p === "decisions" && waiting > 0 ? (
      <span className="places__count" role="img" aria-label={t("notifications.summaryWaiting", { count: waiting })}>
        {badgeCount(waiting)}
      </span>
    ) : p === "review" && lab && reviewTotal > 0 ? (
      <span className="places__count" role="img" aria-label={reviewAria}>
        {badgeCount(reviewTotal)}
      </span>
    ) : (p === "portal" && portalWaits) || (p === "review" && !lab && reviewsWaiting > 0) ? (
      <span
        className="places__dot"
        role="img"
        aria-label={p === "review" ? t("places.reviewWaiting", { count: reviewsWaiting }) : t("places.portalWaiting")}
      />
    ) : null;
  return (
    <nav className="places" aria-label={t("places.nav")}>
      {shown.map((p) => (
        <Link
          key={p}
          to={PLACE_TO[p]}
          params={{ orgId: org.id }}
          className="places__item"
          data-place={p}
          aria-current={here === p ? "page" : undefined}
          aria-label={p === "whatsapp" && whatsappCount > 0 ? `WhatsApp · ${whatsappCount}` : undefined}
          data-unread={p === "tools" ? tasks.unread > 0 : undefined}
          onClick={
            p === "conversations" && drawer?.compact && !drawer.open && onHome
              ? (e) => {
                  e.preventDefault();
                  drawer.show();
                }
              : undefined
          }
        >
          {p === "whatsapp" ? <WhatsAppMark size={18} /> : <Icon name={PLACE_ICONS[p]} size={18} />}
          <span className="places__label">{label(p)}</span>
          {mark(p)}
        </Link>
      ))}
    </nav>
  );
}

// ── Phone browser bottom tab bar (1:1 parity with the iPhone app's tab bar) ──

export {
  countToSchedule,
  countUnreadConversations,
  countUnreadThreads,
  MOBILE_TABS,
  type MobileTabId,
  mobilePlaceOfPath,
  mobileTabBadge,
  mobileTabItems,
  phoneNotices,
} from "./mobile-tab-items";
export { PlacesTabBar } from "./PlacesTabBar";
