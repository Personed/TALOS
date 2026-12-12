import type { Channel, ThreadInfo } from "@talos/client";
import { type PLACE_PATHS, type Place, placeOfPath } from "@talos/client/lib/places";
import type { MobilePlaceGlyph, MobileTabItem } from "@talos/ui";
import type { TFunction } from "i18next";
import { mobileTabBadge, onNoticesPage } from "./phone-places";

export { countToSchedule, mobileTabBadge, phoneNotices } from "./phone-places";

const looksUnread = (c: Pick<Channel, "isMember" | "unreadCount" | "muted">) =>
  c.isMember && !c.muted && (c.unreadCount ?? 0) > 0;

/** A place of the phone's tab bar: what waits on the person is the top bar's bell (`PhoneNotices`), never a tab. */
export type MobileTabId = Exclude<Place, "decisions">;

/**
 * The four places of the mobile tab bar, in the exact order of `apps/mobile/src/features/shell/places.ts`: what waits
 * on the person left the bar for the bell at the top (the owner, 4 December 2026, docs/adr/doug-0045-simple-mode.md).
 */
export const MOBILE_TABS: readonly {
  id: MobileTabId;
  mobilePlace: "chats" | "portal" | "review" | "tools";
  to: `/org/$orgId${(typeof PLACE_PATHS)[MobileTabId]}`;
  glyph: MobilePlaceGlyph;
}[] = [
  { id: "conversations", mobilePlace: "chats", to: "/org/$orgId/conversations", glyph: "chat" },
  { id: "portal", mobilePlace: "portal", to: "/org/$orgId/portal", glyph: "portal" },
  { id: "review", mobilePlace: "review", to: "/org/$orgId/review", glyph: "review" },
  { id: "tools", mobilePlace: "tools", to: "/org/$orgId/tools", glyph: "tools" },
];

/** Channels and DMs with unread messages, leaving out muted channels and hidden agents (matches `apps/mobile`). */
export function countUnreadConversations(input: {
  channels: readonly Pick<Channel, "isMember" | "unreadCount" | "muted">[];
  dms: readonly { unread: number; with: { type: string; id: string } }[];
  hiddenAgents?: ReadonlySet<string>;
}): number {
  const unreadChannels = input.channels.filter(looksUnread).length;
  const unreadDms = input.dms.filter(
    (d) => d.unread > 0 && !(d.with.type === "agent" && input.hiddenAgents?.has(d.with.id)),
  ).length;
  return unreadChannels + unreadDms;
}

/** Thread and mission rows with unread replies (matches `apps/mobile`). */
export function countUnreadThreads(threads: readonly Pick<ThreadInfo, "unread">[]): number {
  return threads.filter((thread) => (thread.unread ?? 0) > 0).length;
}

/** Which tab is active for a workspace path in the phone browser; none on the bell's own page. */
export function mobilePlaceOfPath(pathname: string, lab: boolean): Place | null {
  if (/^\/org\/[^/]+\/settings\/(?:vault|devices)(?:\/|$)/.test(pathname)) return "tools";
  if (onNoticesPage(pathname, lab)) return null;
  return placeOfPath(pathname);
}

/** Builds the four mobile tab bar items with labels, glyphs, routes, and badges matching `apps/mobile`. */
export function mobileTabItems(
  t: TFunction,
  orgId: string,
  pathname: string,
  counts: Record<MobileTabId, number>,
  options: { portalOn: boolean; lab: boolean },
): MobileTabItem[] {
  const active = mobilePlaceOfPath(pathname, options.lab);
  return MOBILE_TABS.map((tab) => {
    const href = tab.to.replace("$orgId", orgId);
    const rawCount = tab.id === "portal" && !options.portalOn ? 0 : Math.max(0, Math.floor(counts[tab.id] || 0));
    const badge = mobileTabBadge(rawCount);
    return {
      id: tab.id,
      label: t(`places.${tab.id}`),
      glyph: tab.glyph,
      href,
      active: active === tab.id,
      ...(badge ? { badge, badgeLabel: t("notifications.summaryWaiting", { count: rawCount }) } : {}),
    };
  });
}
