/*
 * The lab's shape for the workspace (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26, and the list's clean pass
 * of its addendum 2026-12-08): on the left one list of conversations (the workspace's switcher with a quiet "+" and the
 * toggle on its line; Todas, Não lidas and the person's categories as words, the search a glyph at their end that opens
 * a field in their place; the Doug alone and large on top, in a line with what it last said; what the person pinned as
 * a strip of faces under it; then everything by its last message, each row a face, a name, a time and a last line);
 * on the right a slim rail of pages, the person's face at its foot. Every person gets it, Modo Dev or not; only a
 * server from before the choice keeps the full sidebar (`Sidebar.tsx`, `labShape`). Nothing here reads or changes
 * anything new: it draws the lists the app already loads.
 */

import type { Agent, Channel, DirectMessage, Member, SidebarFolder } from "@talos/client";
import {
  RECENT_PREFETCH,
  runningAgents,
  useAgentGroups,
  useAgentStatuses,
  useAllAgents,
  useChannels,
  useDms,
  useNotificationCount,
  usePrefetchMessages,
  usePrefetchRecent,
  useSidebarView,
  useVideoReviews,
  useWhatsApp,
} from "@talos/client";
import { canTalk, hiddenAgentIds } from "@talos/client/lib/audience";
import { channelTitle } from "@talos/client/lib/channel-name";
import { formatTime } from "@talos/client/lib/format";
import { GROUP_MARK } from "@talos/client/lib/group-faces";
import {
  addFolder,
  bySector,
  type ConversationKey,
  chatList,
  deleteFolder,
  FOLDER_NAME_MAX,
  folderOf,
  type Listed,
  moveToFolder,
  renameFolder,
  sectorFolders,
  sectorOfTab,
  sectorsWith,
  sectorTab,
  setFolderItems,
} from "@talos/client/lib/lab-list";
import { previewBody } from "@talos/client/lib/message-body";
import { can, makesAgents } from "@talos/client/lib/permissions";
import { railSplit } from "@talos/client/lib/rail-pages";
import { isRightHand } from "@talos/client/lib/right-hand";
import { shownName } from "@talos/client/lib/shown-name";
import { pinOfKey, placeAmong } from "@talos/client/lib/sidebar-view";
import { badgeCount, looksUnread } from "@talos/client/lib/unread";
import { whatsappShown, whatsappWaiting } from "@talos/client/lib/whatsapp-shown";
import {
  Avatar,
  Button,
  Checkbox,
  CountBadge,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  DougMark,
  EDGE_ROOM,
  Field,
  Icon,
  type IconName,
  Input,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuSeparator,
  MenuSub,
  RoleMark,
  Skeleton,
  TIP_GAP,
  TIP_HOLD_MS,
  TIP_HOLD_SLOP,
  useAfterSkeleton,
} from "@talos/ui";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type CSSProperties,
  type KeyboardEvent,
  lazy,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence, usePersonPresence } from "@/hooks/usePresence";
import { useSidebarPins } from "@/hooks/useSidebarPins";
import { type SectionId, useSidebarSections } from "@/hooks/useSidebarSections";
import { useUnreadTitle } from "@/hooks/useUnreadTitle";
import { useAfterBoot } from "@/lib/after-boot";
import { type MenuEntry, openContextMenu } from "@/lib/context-menu";
import { inDesktopApp } from "@/lib/desktop-env";
import { entityMenu } from "@/lib/entity-menu";
import { markOpen } from "@/lib/perf";
import { useStreams } from "@/realtime/context";
import { AgentAvatar } from "../AgentAvatar";
import { useLocalAppsWords } from "../local-apps/words";
import { useMarketplaceWords } from "../marketplace/words";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "../NavDrawer";
import { useNewAgent } from "../new-agent/NewAgentDialog";

const LazyNewChannelDialog = lazy(() => import("../NewChannelDialog").then((m) => ({ default: m.NewChannelDialog })));

import { AccountMenu, MenuWorkspaces } from "../AccountMenu";
import { useOrg } from "../org-context";
import { ChannelPhoto } from "../ProfilePhoto";
import { openPalette, useSidebarCollapsed } from "../shell-events";
import { useHiddenTools, useLocalAppsOn, useMediaOn, usePortalOn } from "../sidebar-setup-hooks";
import { UpdatesPanel, useUnseenUpdates, useUpdatesWords } from "../updates/UpdatesPanel";
import { useReviewWords } from "../video-review/words";
import { WhatsAppMark } from "../whatsapp/WhatsAppMark";
import { ConversationsGhost, ConversationsLoading, GHOST_NAMES } from "./ConversationsGhost";
import { useSlidingIndicator, useSpecularPointer } from "./lab-motion";
import { RailSetupDialog } from "./RailSetup";
import { RailUsage } from "./RailUsage";
import { RailWallet } from "./RailWallet";
import { attachSideDrag, type SideDrag, type SideDragOptions } from "./side-drag";

/** What the list shows: everything, or one kind. */
type Kind = "all" | "agents" | "people" | "groups";
const KINDS: readonly Kind[] = ["all", "agents", "people", "groups"];

/** One conversation of the list: an agent, a person or a group, with where it opens and what it last said. */
interface Row extends Listed {
  kind: "agent" | "person" | "group";
  line: string | null;
  unread: number;
  /** Mentions of me (a group's): the red count. A DM's unread messages are all for me. */
  calls: boolean;
  channelId: string | null;
  agent?: Agent;
  member?: Member;
  channel?: Channel;
  /** The Doug (the right hand, ADR 0137): alone and large on top of the list. */
  doug?: boolean;
}

/** How far the tabs' strip fades on a side with more (`.lab-side__tablist[data-more-*]`, the same 32 px). */
const TAB_FADE = 32;

/** Which pins list holds a row (`SidebarView.pins`). */
const PIN_KIND = { agent: "agents", person: "people", group: "channels" } as const;
const idOfKey = (key: string) => key.slice(2);

/** A drag's answers until the sidebar's own are in place (its first layout effect): nothing moves. */
const NO_DRAG: SideDragOptions = {
  hasRoom: () => false,
  label: () => "",
  onMove: () => {},
  onPin: () => {},
  onUnpin: () => {},
};

/** "14:32" today, "26 nov" before. */
function when(language: string, iso: string) {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return formatTime(language, iso);
  return d.toLocaleDateString(language, { day: "numeric", month: "short" }).replace(".", "");
}

/** What a category dialog is for: a new one (with a conversation to put in it), or renaming one. */
type FolderDialog = { mode: "new"; key?: ConversationKey } | { mode: "rename"; folder: SidebarFolder };

export { ConversationsGhost, ConversationsLoading };

/** The conversations, left of the page: the lab's sidebar. */
export function LabSidebar() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const router = useRouter();
  const warmedDesktopForRef = useRef<string | null>(null);
  const dir = useDirectory(orgId);
  const dmsQuery = useDms(orgId);
  const channelsQuery = useChannels(orgId);
  const dms = dmsQuery.data ?? [];
  const channels = channelsQuery.data ?? [];
  // The list's first load: its shapes stand in its place (never "nothing here" before anything came), and the rows
  // fade up over them when they arrive.
  const listLoading =
    useAllAgents(orgId).data === undefined || dmsQuery.data === undefined || channelsQuery.data === undefined;
  const listArrived = useAfterSkeleton(listLoading);
  const prefetch = usePrefetchMessages(orgId);
  const booted = useAfterBoot();
  usePrefetchRecent(orgId, inDesktopApp() ? 14 : RECENT_PREFETCH, { enabled: booted || inDesktopApp() });
  const hidden = useMemo(() => hiddenAgentIds(org, dir.agents), [org, dir.agents]);
  useUnreadTitle(orgId, hidden);
  const drawer = useNavDrawer();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  useSpecularPointer(!compact);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  // The search is a glyph at the tabs' end until asked for, then a field in the tabs' place (the owner, 8 December
  // 2026). Closing it clears what was typed and filtered, so nothing narrows the list out of sight.
  const [searching, setSearching] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const closeSearch = () => {
    setSearching(false);
    setQuery("");
    setKind("all");
  };
  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching]);
  // The tab over the list: Todas, Não lidas, or one of the person's categories (its id).
  const [tab, setTab] = useState<string>("all");
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
  const newAgent = useNewAgent();
  const { view, setView, toggle, order, move, pinAt, unpin, hasRoom } = useSidebarPins();
  const folders = view.folders ?? [];
  // The team's sectors (agent groups, ADR 0083): tabs after Não lidas and, on Todas, parts of the list that close
  // (issue #486). The same for everyone; a closed one stays closed for this person (`useSidebarSections`).
  const groups = useAgentGroups(orgId).data ?? [];
  const parts = useSidebarSections(me.user.id, orgId);
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));
  // A search looks through every conversation, whatever tab was open: the tabs are out of sight while it is, and the
  // one that was open comes back when it closes. A category's tab whose category went (deleted here or on another
  // device) falls back to Todas.
  const openFolder =
    searching || tab === "all" || tab === "unread" ? null : (folders.find((f) => f.id === tab) ?? null);
  const unreadOnly = !searching && tab === "unread";
  const folderNames = [...groups, ...folders].map((f) => f.name).join("\n");
  // Past the width the tabs scroll sideways: a soft fade on the side that has more, so no tab ends cut hard.
  const tabsRef = useRef<HTMLDivElement>(null);
  const [tabsMore, setTabsMore] = useState({ start: false, end: false });
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again only when the tabs themselves change, or come back from under the search.
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const read = () => {
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setTabsMore((now) => (now.start === start && now.end === end ? now : { start, end }));
    };
    read();
    el.addEventListener("scroll", read, { passive: true });
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    watch?.observe(el);
    return () => {
      el.removeEventListener("scroll", read);
      watch?.disconnect();
    };
  }, [folderNames, searching]);
  // The chosen tab stays whole in sight, clear of the fade on either side: opening a category brings its "…" to the
  // row's end, which takes that room from the strip, and a tab chosen half out of sight comes all the way in. The
  // strip alone is moved, never whatever else scrolls around it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at again when the choice or the tabs change.
  useLayoutEffect(() => {
    const el = tabsRef.current;
    const chosen = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!el || !chosen) return;
    const strip = el.getBoundingClientRect();
    const box = chosen.getBoundingClientRect();
    const before = box.left - strip.left - TAB_FADE;
    const after = box.right - strip.right + TAB_FADE;
    if (before < 0) el.scrollLeft += before;
    else if (after > 0) el.scrollLeft += after;
  }, [tab, folderNames, searching]);

  const dmOf = new Map(dms.map((d) => [d.with.id, d]));
  const dmChannels = new Set(dms.map((d) => d.channelId));
  const rightHand = dir.agents.find((a) => isRightHand(a) && a.canTalk !== false);
  const dmLine = (d: DirectMessage | undefined) =>
    d?.lastMessage ? previewBody(t, d.lastMessage.body, d.lastMessage.meta ?? null, d.lastMessage.mediaKind) : null;

  const agentRows: Row[] = dir.agents
    .filter((a) => canTalk(a) && !hidden.has(a.id))
    .map((a) => {
      const d = dmOf.get(a.id);
      return {
        key: `a:${a.id}` as const,
        kind: "agent",
        // A team's names in capitals ("SONY") read as names here, as everywhere (`shownName`).
        name: shownName(a.name),
        at: d?.lastMessage?.createdAt ?? null,
        // With nothing said yet, the line is its role (`ConversationRow`): no tag beside the name.
        line: dmLine(d),
        unread: d?.unread ?? 0,
        calls: true,
        channelId: d?.channelId ?? null,
        agent: a,
        doug: a === rightHand,
      };
    });
  const personRows: Row[] = dms.flatMap((d) => {
    const member = d.with.type === "person" ? dir.memberById.get(d.with.id) : undefined;
    if (!member || member.userId === me.user.id) return [];
    return [
      {
        key: `p:${member.userId}` as const,
        kind: "person" as const,
        name: member.name,
        at: d.lastMessage?.createdAt ?? d.openedAt ?? null,
        line: dmLine(d),
        unread: d.unread,
        calls: true,
        channelId: d.channelId,
        member,
      },
    ];
  });
  const firstAgentId = agentRows[0]?.agent?.id;
  const firstPersonId = personRows[0]?.member?.userId;
  useEffect(() => {
    if (!inDesktopApp() || (!firstAgentId && !firstPersonId) || warmedDesktopForRef.current === orgId) return;
    warmedDesktopForRef.current = orgId;
    let alive = true;
    let stop: (() => void) | undefined;
    void import("@/lib/desktop").then((m) => {
      if (!alive) return;
      stop = m.scheduleWarmDesktopDmRoutes(router, orgId, firstAgentId, firstPersonId);
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, [orgId, router, firstAgentId, firstPersonId]);
  const groupRows: Row[] = channels
    .filter((c) => c.isMember && !dmChannels.has(c.id))
    .map((c) => ({
      key: `c:${c.id}` as const,
      kind: "group",
      name: channelTitle(c),
      at: c.lastMessage?.createdAt ?? null,
      line: c.lastMessage
        ? [
            c.lastMessage.authorName,
            previewBody(t, c.lastMessage.preview, c.lastMessage.meta ?? null, c.lastMessage.mediaKind),
          ]
            .filter(Boolean)
            .join(": ")
        : c.topic || null,
      unread: looksUnread(c) ? (c.unreadCount ?? 0) : 0,
      calls: (c.mentionCount ?? 0) > 0,
      channelId: c.id,
      channel: c,
    }));

  // A sector's tab and part only where the person sees one of its agents. A sector's tab gone (deleted, or its agents
  // hidden) falls back to Todas, as a category's does.
  const sectors = sectorsWith(groups, agentRows);
  const shownSectorId = searching ? null : sectorOfTab(tab);
  const openSector = shownSectorId ? (sectors.find((g) => g.id === shownSectorId) ?? null) : null;
  const atWork = useAtWork(orgId);

  const q = query.trim().toLocaleLowerCase(i18n.language);
  const ofKind = (r: Row) =>
    kind === "all" ||
    (kind === "agents" && r.kind === "agent") ||
    (kind === "people" && r.kind === "person") ||
    (kind === "groups" && r.kind === "group");
  const keep = (r: Row) =>
    ofKind(r) && (!q || r.name.toLocaleLowerCase(i18n.language).includes(q)) && (!unreadOnly || r.unread > 0);
  const everyRow = [...agentRows, ...personRows, ...groupRows];
  const rows = everyRow.filter(keep);
  const unreadCount = everyRow.filter((r) => r.unread > 0).length;
  // In the person's own order (`pinnedOrder`): the strip, the pinned on top of another tab and the collapsed rail
  // all stand in it.
  const pinnedKeys = new Set<string>(order);
  // One list as WhatsApp's (the owner, 29 November 2026): the Doug alone and large on top of Todas, then the pinned,
  // then everything by its last message, newest first, with no sections. A category is a tab: its rows alone.
  const doug = !unreadOnly && !openFolder && !openSector ? rows.find((r) => r.doug) : undefined;
  const listed = chatList(
    rows.filter((r) => r !== doug),
    pinnedKeys,
    openSector ? sectorFolders([openSector]) : folders,
    openFolder?.id ?? (openSector ? sectorTab(openSector.id) : null),
  );
  // On Todas at rest the pinned are a strip of faces under the Doug, out of the list (the owner, 8 December 2026).
  // Wherever a name is being looked for (a search, a filter, Não lidas, a category) they are rows again, on top,
  // closed by one hairline where others follow.
  const stripOn = !unreadOnly && !openFolder && !openSector && !q && kind === "all";
  const apart = pinsApart(listed, pinnedKeys);
  const strip = stripOn ? apart.pinned : [];
  const inList = stripOn ? apart.rest : listed;
  const pinnedOnTop = stripOn || apart.rest.length === 0 ? 0 : apart.pinned.length;
  // Todas at rest in the team's sectors, each a part that closes, then every other conversation in one more (issue
  // #486). A long team's sectors start closed, as the full sidebar's did; closed, a part still says who works and how
  // much is unread in it. With no sector (or all of them pinned) the list stays one list.
  const grouped = stripOn ? bySector(inList, sectors) : null;
  const inParts = grouped !== null && grouped.sectors.length > 0;
  const partsOpen = agentRows.length <= 12;
  const partIds: SectionId[] = [...sectors.map((g) => `group:${g.id}` as const), "lab:rest"];
  const managesAgents = can(org, "manage_agents");
  const partEntries = (label: string): MenuEntry[] => [
    { kind: "header", label },
    {
      kind: "item",
      id: "parts-close",
      label: t("sidebarAgents.collapseAll"),
      icon: "chevronUp",
      run: () => parts.setAll(partIds, false),
    },
    {
      kind: "item",
      id: "parts-open",
      label: t("sidebarAgents.expandAll"),
      icon: "chevronDown",
      run: () => parts.setAll(partIds, true),
    },
    ...(managesAgents
      ? ([
          { kind: "separator" },
          {
            kind: "item",
            id: "sectors-edit",
            label: t("lab.sectors.edit"),
            icon: "layers",
            run: () => void navigate({ to: "/org/$orgId/team", params: { orgId }, search: { view: "sectors" } }),
          },
        ] satisfies MenuEntry[])
      : []),
  ];
  // The faces the strip shows, and a place among them as a place among every pin: one with no conversation to show
  // keeps its own (`placeAmong`).
  const shownPins = strip.map((r) => r.key);
  const movePinned = (key: string, to: number) => move(key, placeAmong(order, shownPins, key, to));
  const nothing = !doug && listed.length === 0;
  const emptyWords =
    openFolder && !q && kind === "all"
      ? t("lab.folders.empty")
      : unreadOnly && !q
        ? t("lab.noUnread")
        : t("lab.noMatch");

  const rowMenu = (r: Row) => {
    const inFolder = folderOf(folders, r.key);
    const pinned = pinnedKeys.has(r.key);
    return (
      <>
        <MenuItem icon="pin" onSelect={() => toggle(PIN_KIND[r.kind], idOfKey(r.key))}>
          {pinned ? t("sidebarPins.unpin") : t("sidebarPins.pin")}
        </MenuItem>
        <MenuSub icon="folder" label={t("lab.folders.moveTo")}>
          {folders.map((f) => (
            <MenuItem
              key={f.id}
              icon="folder"
              disabled={inFolder?.id === f.id}
              onSelect={() => setFolders((now) => moveToFolder(now, r.key, f.id))}
            >
              {f.name}
            </MenuItem>
          ))}
          {folders.length > 0 && <MenuSeparator />}
          <MenuItem icon="folderPlus" onSelect={() => setFolderDialog({ mode: "new", key: r.key })}>
            {t("lab.folders.new")}
          </MenuItem>
        </MenuSub>
        {inFolder && (
          <MenuItem icon="close" onSelect={() => setFolders((now) => moveToFolder(now, r.key, null))}>
            {t("lab.folders.takeOut", { name: inFolder.name })}
          </MenuItem>
        )}
      </>
    );
  };
  // The same menu for a right click, the menu key and a finger held on a face (`openContextMenu` draws no submenu:
  // the categories under their own heading). A pinned face in the strip has no "…", so this is its only menu, and
  // where the keys and a finger find what a drag does: a place to the left or to the right, and off the pinned.
  const rowEntries = (r: Row): MenuEntry[] => {
    const inFolder = folderOf(folders, r.key);
    const at = shownPins.indexOf(r.key);
    return [
      { kind: "header", label: r.name },
      {
        kind: "item",
        id: "pin",
        label: pinnedKeys.has(r.key) ? t("sidebarPins.unpin") : t("sidebarPins.pin"),
        icon: "pin",
        run: () => toggle(PIN_KIND[r.kind], idOfKey(r.key)),
      },
      ...(at >= 0 && shownPins.length > 1
        ? ([
            {
              kind: "item",
              id: "pin-left",
              label: t("sidebarPins.moveLeft"),
              icon: "chevronLeft",
              disabled: at === 0,
              run: () => movePinned(r.key, at - 1),
            },
            {
              kind: "item",
              id: "pin-right",
              label: t("sidebarPins.moveRight"),
              icon: "chevronRight",
              disabled: at === shownPins.length - 1,
              run: () => movePinned(r.key, at + 1),
            },
          ] satisfies MenuEntry[])
        : []),
      { kind: "separator" },
      { kind: "header", label: t("lab.folders.moveTo") },
      ...folders.map(
        (f): MenuEntry => ({
          kind: "item",
          id: `folder-${f.id}`,
          label: f.name,
          icon: "folder",
          disabled: inFolder?.id === f.id,
          run: () => setFolders((now) => moveToFolder(now, r.key, f.id)),
        }),
      ),
      {
        kind: "item",
        id: "folder-new",
        label: t("lab.folders.new"),
        icon: "folderPlus",
        run: () => setFolderDialog({ mode: "new", key: r.key }),
      },
      ...(inFolder
        ? ([
            { kind: "separator" },
            {
              kind: "item",
              id: "folder-out",
              label: t("lab.folders.takeOut", { name: inFolder.name }),
              icon: "close",
              run: () => setFolders((now) => moveToFolder(now, r.key, null)),
            },
          ] satisfies MenuEntry[])
        : []),
    ];
  };
  // A category's own menu: on its tab (a right click, the menu key) and behind the "…" at the tabs' end while it is
  // the one open.
  const removeFolder = (f: SidebarFolder) => {
    setFolders((now) => deleteFolder(now, f.id));
    setTab("all");
  };
  const folderEntries = (f: SidebarFolder): MenuEntry[] => [
    { kind: "header", label: f.name },
    {
      kind: "item",
      id: "edit",
      label: t("lab.folders.edit"),
      icon: "edit",
      run: () => setFolderDialog({ mode: "rename", folder: f }),
    },
    {
      kind: "item",
      id: "delete",
      label: t("lab.folders.delete"),
      icon: "trash",
      danger: true,
      run: () => removeFolder(f),
    },
  ];
  // One stable way to each menu, drawn only when it opens (with what is true then): the rows stay memoized.
  const menuOf = useRef(rowMenu);
  const entriesOf = useRef(rowEntries);
  useLayoutEffect(() => {
    menuOf.current = rowMenu;
    entriesOf.current = rowEntries;
  });
  // The pinned faces, moved by hand (`side-drag.ts`): on Todas at rest, where the strip is. It listens on the list's
  // scroller and asks here what it may do; once the strip shows what was let go, the hand's arrangement gives way.
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<SideDrag | null>(null);
  const dragWith = useRef<SideDragOptions>(NO_DRAG);
  useLayoutEffect(() => {
    dragWith.current = {
      hasRoom,
      label: (what, key) =>
        what === "full" ? t(`sidebarPins.full.${pinOfKey(key)?.kind ?? "agents"}`) : t(`sidebarPins.${what}`),
      onMove: movePinned,
      onPin: (key, to) => pinAt(key, placeAmong(order, shownPins, key, to)),
      onUnpin: unpin,
      tipGap: TIP_GAP,
      edgeRoom: EDGE_ROOM,
    };
  });
  const railed = !compact && collapsed;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stripOn || railed) return;
    const drag = attachSideDrag(el, () => dragWith.current);
    dragRef.current = drag;
    return () => {
      dragRef.current = null;
      drag.detach();
    };
  }, [stripOn, railed]);
  const stripKeys = shownPins.join(" ");
  // biome-ignore lint/correctness/useExhaustiveDependencies: whenever the strip's faces change, in the same frame.
  useLayoutEffect(() => {
    dragRef.current?.settle();
  }, [stripKeys]);
  const renderMenu = useCallback((r: Row) => menuOf.current(r), []);
  const renderEntries = useCallback((r: Row) => entriesOf.current(r), []);
  const rowOf = (r: Row) => (
    <ConversationRow key={r.key} row={r} onPrefetch={prefetch} menu={renderMenu} entries={renderEntries} />
  );
  const createItems = [
    <MenuItem key="message" icon="message" onSelect={openPalette}>
      {t("shell.sidebarMenu.newMessage")}
    </MenuItem>,
    ...(can(org, "create_channels")
      ? [
          <MenuItem key="group" icon="channel" onSelect={() => setCreatingChannel(true)}>
            {t("lab.newGroup")}
          </MenuItem>,
        ]
      : []),
    ...(makesAgents(org)
      ? [
          <MenuItem
            key="agent"
            icon="agent"
            onSelect={() =>
              newAgent ? newAgent.open() : void navigate({ to: "/org/$orgId/agents/new", params: { orgId } })
            }
          >
            {t("shell.createAgent")}
          </MenuItem>,
        ]
      : []),
  ];

  // Collapsed: the conversations as a column of faces (the owner, 28 November 2026), every one of them, in the list's
  // order with no search, filter or tab: the Doug, the pinned where the strip keeps them, then the rest by its last
  // message.
  if (railed) {
    const all = pinsApart(
      chatList(
        everyRow.filter((r) => !r.doug),
        pinnedKeys,
      ),
      pinnedKeys,
    );
    return (
      <ConversationsRail
        doug={everyRow.find((r) => r.doug) ?? null}
        rows={[...all.pinned, ...all.rest]}
        loading={listLoading}
        onExpand={toggleCollapsed}
        onPrefetch={prefetch}
        createItems={createItems}
        creating={
          creatingChannel ? (
            <Suspense fallback={null}>
              <LazyNewChannelDialog open onOpenChange={setCreatingChannel} category={null} />
            </Suspense>
          ) : null
        }
      />
    );
  }

  return (
    <nav className="sidebar lab-side" aria-label={t("shell.nav")} {...drawer?.navProps}>
      <div className="lab-side__top">
        <Menu
          align="start"
          className="profile-menu"
          trigger={
            <button type="button" className="lab-side__org" aria-label={t("shell.workspaceMenuOf", { name: org.name })}>
              <DougMark size={24} className="lab-side__org-mark" />
              <span className="lab-side__org-name">{org.name}</span>
              <Icon name="chevronsUpDown" size={16} />
            </button>
          }
        >
          <MenuWorkspaces />
        </Menu>
        {/* What starts something new, a quiet glyph on the workspace's line: a message, a group, an agent, a category. */}
        <Menu
          align="end"
          label={t("lab.new")}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="plus"
              className="lab-side__new"
              aria-label={t("lab.new")}
              title={t("lab.new")}
            />
          }
        >
          {createItems}
          <MenuSeparator />
          <MenuItem icon="folderPlus" onSelect={() => setFolderDialog({ mode: "new" })}>
            {t("lab.folders.new")}
          </MenuItem>
        </Menu>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="sidebar"
          data-sidebar-toggle=""
          aria-label={compact ? t("shell.closeNav") : t("shell.collapseNav")}
          title={compact ? t("shell.closeNav") : t("shell.collapseNav")}
          onClick={compact ? () => drawer?.close({ restoreFocus: true }) : toggleCollapsed}
        />
      </div>

      <div className="lab-side__tabs">
        {searching ? (
          <label className="lab-side__search">
            <Icon name="search" size={16} />
            <input
              ref={searchInput}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.preventDefault();
                e.stopPropagation();
                closeSearch();
                searchToggle.current?.focus();
              }}
              placeholder={t("lab.search")}
              aria-label={t("lab.search")}
            />
            <Menu
              align="end"
              label={t("lab.filter")}
              trigger={
                <button
                  type="button"
                  className="lab-side__filter"
                  aria-label={t("lab.filter")}
                  title={t("lab.filter")}
                  data-on={kind !== "all" || undefined}
                >
                  <Icon name="filter" size={16} />
                </button>
              }
            >
              <MenuRadioGroup
                label={t("lab.filter")}
                value={kind}
                onValueChange={(v) => setKind(v as Kind)}
                options={KINDS.map((value) => ({ value, label: t(`lab.kinds.${value}`) }))}
              />
            </Menu>
          </label>
        ) : (
          <div
            ref={tabsRef}
            role="tablist"
            aria-label={t("lab.show")}
            className="lab-side__tablist"
            data-more-start={tabsMore.start || undefined}
            data-more-end={tabsMore.end || undefined}
          >
            <button
              type="button"
              role="tab"
              aria-selected={!unreadOnly && !openFolder && !openSector}
              onClick={() => setTab("all")}
            >
              <TabWord>{t("lab.all")}</TabWord>
            </button>
            <button type="button" role="tab" aria-selected={unreadOnly} onClick={() => setTab("unread")}>
              <TabWord>{t("lab.unread")}</TabWord>
              {unreadCount > 0 && <span className="lab-side__tab-count">{badgeCount(unreadCount)}</span>}
            </button>
            {/* The team's sectors, each a tab of its own with its mark: its agents alone, newest first. */}
            {sectors.map((g) => (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={openSector?.id === g.id}
                onClick={() => setTab(sectorTab(g.id))}
                {...entityMenu(() => partEntries(g.name))}
              >
                <RoleMark color={g.color ?? "graphite"} icon={g.icon ?? "person"} size={16} />
                <TabWord>{g.name}</TabWord>
              </button>
            ))}
            {/* The person's categories, each a tab of its own: the list filtered to it, still newest first. */}
            {folders.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={openFolder?.id === f.id}
                onClick={() => setTab(f.id)}
                {...entityMenu(() => folderEntries(f))}
              >
                <TabWord>{f.name}</TabWord>
              </button>
            ))}
          </div>
        )}
        {/* The open category's own menu, in sight only while it is the one open. */}
        {openFolder && (
          <Menu
            align="end"
            label={openFolder.name}
            trigger={
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon="more"
                aria-label={t("lab.folders.options", { name: openFolder.name })}
                title={t("lab.folders.options", { name: openFolder.name })}
              />
            }
          >
            <MenuItem icon="edit" onSelect={() => setFolderDialog({ mode: "rename", folder: openFolder })}>
              {t("lab.folders.edit")}
            </MenuItem>
            <MenuItem icon="trash" danger onSelect={() => removeFolder(openFolder)}>
              {t("lab.folders.delete")}
            </MenuItem>
          </Menu>
        )}
        {/* One button in one place: it opens the search and, as "×", closes it, so the pointer never has to move. */}
        <Button
          ref={searchToggle}
          variant="ghost"
          size="sm"
          iconOnly
          icon={searching ? "close" : "search"}
          className="lab-side__find"
          aria-label={searching ? t("common.close") : t("lab.search")}
          title={searching ? t("common.close") : t("lab.search")}
          onClick={() => (searching ? closeSearch() : setSearching(true))}
        />
      </div>

      <div ref={scrollRef} className={cx("lab-side__scroll", listArrived && "ac-after-skeleton")}>
        {listLoading && <ConversationsLoading />}
        {doug && <DougHero row={doug} onPrefetch={prefetch} />}
        {/* On Todas the strip is there with nothing pinned too (out of sight, `data-empty`): where a row dragged up
            is let go to pin it. Its hairline goes with it: a plain box, drawn and never said, since an `<hr>` is a
            separator to a screen reader and the sidebar's one separator is the edge that resizes it (ui-polish rule
            77). */}
        {stripOn && <PinnedStrip rows={strip} onPrefetch={prefetch} entries={renderEntries} />}
        {stripOn && inList.length > 0 && <div className="lab-side__sep" />}
        {inParts &&
          grouped.sectors.map(({ sector: g, rows: inSector }) => (
            <ListPart
              key={g.id}
              id={`group:${g.id}`}
              label={g.name}
              mark={<RoleMark color={g.color ?? "graphite"} icon={g.icon ?? "person"} size={16} />}
              rows={inSector}
              open={parts.isOpen(`group:${g.id}`, partsOpen)}
              onToggle={() => parts.toggle(`group:${g.id}`, partsOpen)}
              atWork={atWork}
              entries={() => partEntries(g.name)}
            >
              {inSector.map(rowOf)}
            </ListPart>
          ))}
        {inParts && grouped.rest.length > 0 && (
          <ListPart
            id="lab:rest"
            label={t("lab.sectors.rest")}
            rows={grouped.rest}
            open={parts.isOpen("lab:rest")}
            onToggle={() => parts.toggle("lab:rest")}
            atWork={atWork}
            entries={() => partEntries(t("lab.sectors.rest"))}
          >
            {grouped.rest.map(rowOf)}
          </ListPart>
        )}
        {!inParts && inList.length > 0 && (
          <ul className="lab-side__list lab-side__list--all">
            {inList.flatMap((r, i) =>
              i === pinnedOnTop && i > 0
                ? [<li key="pinned-end" aria-hidden="true" className="lab-side__sep" />, rowOf(r)]
                : [rowOf(r)],
            )}
          </ul>
        )}
        {nothing && !listLoading && <p className="lab-side__empty">{emptyWords}</p>}
        {/* An empty category's way to fill it: the same dialog that made it. */}
        {nothing && !listLoading && openFolder && !q && kind === "all" && (
          <Button
            size="sm"
            icon="edit"
            className="lab-side__empty-act"
            onClick={() => setFolderDialog({ mode: "rename", folder: openFolder })}
          >
            {t("lab.folders.edit")}
          </Button>
        )}
      </div>

      {compact && <PageRail inline />}
      {creatingChannel && (
        <Suspense fallback={null}>
          <LazyNewChannelDialog open onOpenChange={setCreatingChannel} category={null} />
        </Suspense>
      )}
      {folderDialog && (
        <FolderDialog
          purpose={folderDialog}
          rows={everyRow}
          folders={folders}
          onClose={() => setFolderDialog(null)}
          onSave={(name, keys) =>
            setFolders((now) => {
              const id = folderDialog.mode === "rename" ? folderDialog.folder.id : crypto.randomUUID().slice(0, 12);
              const named = folderDialog.mode === "rename" ? renameFolder(now, id, name) : addFolder(now, name, id);
              return named ? setFolderItems(named, id, keys) : now;
            })
          }
        />
      )}
    </nav>
  );
}

/** "Nova categoria" and "Renomear categoria": its name. */
/**
 * A category's dialog (the owner, 29 November 2026: "MARKETING CAFÉS DO BRASIL" with the agents and groups I choose):
 * its name and, in the same place, which conversations it holds, a search over them and a box per row. A row already
 * in another category says which; choosing it here moves it, since a conversation is in one category at most.
 */
function FolderDialog({
  purpose,
  rows,
  folders,
  onClose,
  onSave,
}: {
  purpose: FolderDialog;
  rows: Row[];
  folders: SidebarFolder[];
  onClose: () => void;
  onSave: (name: string, keys: ConversationKey[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const editing = purpose.mode === "rename" ? purpose.folder : null;
  const [name, setName] = useState(editing?.name ?? "");
  const [picked, setPicked] = useState<ConversationKey[]>(() =>
    editing ? (editing.items as ConversationKey[]) : purpose.mode === "new" && purpose.key ? [purpose.key] : [],
  );
  const [find, setFind] = useState("");
  const q = find.trim().toLocaleLowerCase(i18n.language);
  const chosen = new Set<string>(picked);
  // What it held when the dialog opened first, then the rest by name: an order that stays put while boxes are
  // ticked (a row never jumps from under the pointer). A search narrows it.
  const [heldAtOpen] = useState(() => new Set<string>(picked));
  const shown = [...rows]
    .filter((r) => !q || r.name.toLocaleLowerCase(i18n.language).includes(q))
    .sort(
      (a, b) =>
        Number(heldAtOpen.has(b.key)) - Number(heldAtOpen.has(a.key)) || a.name.localeCompare(b.name, i18n.language),
    );
  const toggle = (key: ConversationKey, on: boolean) =>
    setPicked((now) => (on ? [...now.filter((k) => k !== key), key] : now.filter((k) => k !== key)));
  const save = () => {
    if (!name.trim()) return;
    onSave(name, picked);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={editing ? t("lab.folders.edit") : t("lab.folders.new")}
      closeLabel={t("common.close")}
      width={440}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <DialogBody className="lab-folder">
          <Field label={t("lab.folders.name")} id="lab-folder-name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={FOLDER_NAME_MAX}
              autoComplete="off"
              autoFocus
              placeholder={t("lab.folders.placeholder")}
            />
          </Field>
          <fieldset className="lab-folder__pick">
            <legend className="lab-folder__legend">
              {t("lab.folders.members")}
              {picked.length > 0 && <span className="lab-folder__count">{picked.length}</span>}
            </legend>
            <label className="lab-side__search lab-folder__find">
              <Icon name="search" size={16} />
              <input
                type="search"
                value={find}
                onChange={(e) => setFind(e.target.value)}
                placeholder={t("lab.folders.find")}
                aria-label={t("lab.folders.find")}
                onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              />
            </label>
            <ul className="lab-folder__list">
              {shown.map((r) => {
                const id = `lab-folder-${r.key}`;
                const other = folders.find((f) => f.id !== editing?.id && f.items.includes(r.key));
                return (
                  <li key={r.key} className="lab-folder__row">
                    <Checkbox id={id} checked={chosen.has(r.key)} onCheckedChange={(on) => toggle(r.key, on)} />
                    <label htmlFor={id} className="lab-folder__label">
                      <FolderFace row={r} />
                      <span className="lab-folder__name">{r.name}</span>
                      {other && !chosen.has(r.key) && (
                        <span className="lab-folder__other">{t("lab.folders.inOther", { name: other.name })}</span>
                      )}
                    </label>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="lab-side__empty">{t("lab.noMatch")}</li>}
            </ul>
          </fieldset>
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim()}>
            {t("common.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A conversation's small face in the category dialog: the agent's, the person's or the group's. */
function FolderFace({ row: r }: { row: Row }) {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="sm" />
  ) : r.member ? (
    <Avatar name={r.name} size="sm" imageUrl={r.member.image} />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={24} className="lab-side__group-face" />
  ) : (
    <Avatar name={r.name} initials={GROUP_MARK} size="sm" className="lab-side__group-face" />
  );
}

/**
 * The pinned apart from the rest, each in the place it keeps: as they were pinned (agents, then people, then groups),
 * never by who spoke last, since a face with no name beside it is found by where it stands.
 */
/**
 * Who of the team works now: a run this tab hears, or the agents' list the rows' faces already read (no poll of its
 * own). Joined as words, so a new read that says the same draws nothing again.
 */
function useAtWork(orgId: string): ReadonlySet<string> {
  const heard = useStreams((st) => [...runningAgents(st)].sort().join());
  const listed = (useAgentStatuses(orgId, false).data ?? [])
    .flatMap((s) => (s.working || s.work?.state === "working" ? [s.agentId] : []))
    .sort()
    .join();
  return useMemo(() => new Set(`${heard},${listed}`.split(",").filter(Boolean)), [heard, listed]);
}

/**
 * A part of Todas that closes (a sector, or the other conversations): its head, a chevron, the sector's mark, its name
 * and how many are in it, then its rows. Closed, the head says what would be missed (the faces of who works in it, its
 * unread) and the conversation open now stays in sight, as the full sidebar's did (issue #486). Its right click and
 * menu key close or open every part, and take who manages agents to the sectors.
 */
function ListPart({
  id,
  label,
  mark,
  rows,
  open,
  onToggle,
  atWork,
  entries,
  children,
}: {
  id: SectionId;
  label: string;
  mark?: ReactNode;
  rows: readonly Row[];
  open: boolean;
  onToggle: () => void;
  atWork: ReadonlySet<string>;
  entries: () => MenuEntry[];
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const bodyId = `lab-part-${id.replace(":", "-")}`;
  const unread = rows.reduce((n, r) => n + r.unread, 0);
  const calls = rows.some((r) => r.unread > 0 && r.calls);
  const working = rows.filter((r) => r.agent && atWork.has(r.agent.id));
  return (
    <section className="lab-side__part" data-open={open || undefined} aria-label={label}>
      <div className="lab-side__part-head" {...entityMenu(entries)}>
        <button
          type="button"
          className="lab-side__part-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
        >
          <Icon name="chevronDown" size={14} className="lab-side__part-chevron" />
          {mark}
          <span className="lab-side__part-name">{label}</span>
          <span className="lab-side__part-count">{rows.length}</span>
        </button>
        {!open && working.length > 0 && (
          <span
            className="lab-side__part-faces"
            role="img"
            aria-label={t("sidebarAgents.working", { count: working.length })}
          >
            {working.slice(0, 3).map((r) => (
              <AgentAvatar key={r.key} agentId={r.agent?.id ?? ""} name={r.name} size="xs" />
            ))}
          </span>
        )}
        {!open && unread > 0 && (
          <CountBadge className={cx("lab-side__part-unread", !calls && "lab-side__face-count--quiet")}>
            {badgeCount(unread)}
          </CountBadge>
        )}
      </div>
      <ul id={bodyId} className="lab-side__list lab-side__list--all lab-side__part-body">
        {children}
      </ul>
    </section>
  );
}

function pinsApart<T extends Listed>(listed: readonly T[], pinned: ReadonlySet<string>): { pinned: T[]; rest: T[] } {
  const place = new Map([...pinned].map((key, i) => [key, i]));
  return {
    pinned: listed.filter((r) => place.has(r.key)).sort((a, b) => (place.get(a.key) ?? 0) - (place.get(b.key) ?? 0)),
    rest: listed.filter((r) => !place.has(r.key)),
  };
}

/**
 * A tab's word, holding the width it has when chosen (bolder, `data-word` drawn unseen under it): choosing a tab
 * never moves the tabs after it.
 */
function TabWord({ children }: { children: string }) {
  return (
    <span className="lab-side__tab-word" data-word={children}>
      {children}
    </span>
  );
}

/**
 * A face with its unread count on its corner (in the accent only when it calls me: a DM, a mention in a group), where
 * there is no line of words to end with it: the pinned strip and the collapsed rail.
 */
function FaceWithCount({ row: r, face }: { row: Row; face: ReactNode }) {
  return (
    <span className="lab-side__face">
      {face}
      {r.unread > 0 && (
        <CountBadge className={cx("lab-side__face-count", !r.calls && "lab-side__face-count--quiet")}>
          {badgeCount(r.unread)}
        </CountBadge>
      )}
    </span>
  );
}

/**
 * Whether two rows draw the same. The list's rows are made again on every render of the sidebar (a keystroke in its
 * search, a presence, a new message elsewhere): a row whose words, counts and people are the same is not drawn again.
 */
export function sameRowLook(a: Row, b: Row): boolean {
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.at === b.at &&
    a.line === b.line &&
    a.unread === b.unread &&
    a.calls === b.calls &&
    a.channelId === b.channelId &&
    a.doug === b.doug &&
    a.agent === b.agent &&
    a.member === b.member &&
    a.channel === b.channel
  );
}

/**
 * A conversation's words: its name and when it last spoke, over one line of what was said, with how much waits at
 * that line's end (in the accent only when it calls me: a DM, a mention in a group).
 */
function RowWords({ row: r, line, nameClass }: { row: Row; line: string | null; nameClass?: string }) {
  const { i18n } = useTranslation();
  return (
    <span className="lab-side__row-text">
      <span className="lab-side__row-top">
        <span className={cx("lab-side__row-name", nameClass)}>{r.name}</span>
        {r.at && (
          <time className="lab-side__row-time" dateTime={r.at}>
            {when(i18n.language, r.at)}
          </time>
        )}
      </span>
      {(line || r.unread > 0) && (
        <span className="lab-side__row-bottom">
          <span className="lab-side__row-line">{line}</span>
          {r.unread > 0 && (
            <CountBadge className={cx("lab-side__count", !r.calls && "lab-side__count--quiet")}>
              {badgeCount(r.unread)}
            </CountBadge>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * The Doug, alone and large on top of the list (the owner, 29 November 2026), in a line as the rows under it (the
 * owner, 8 December 2026): its face, its name, when and what it last said, how much waits. With nothing said yet, the
 * line is its role.
 */
const DougHero = memo(DougHeroRow, (a, b) => a.onPrefetch === b.onPrefetch && sameRowLook(a.row, b.row));

function DougHeroRow({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
  const { org } = useOrg();
  if (!r.agent) return null;
  return (
    <Link
      className="lab-side__doug"
      data-unread={r.unread > 0}
      to="/org/$orgId/dm/agent/$agentId"
      params={{ orgId: org.id, agentId: r.agent.id }}
      onMouseEnter={() => r.channelId && onPrefetch(r.channelId)}
      onFocus={() => r.channelId && onPrefetch(r.channelId)}
      onClick={() => r.channelId && markOpen(r.channelId)}
    >
      <span className="lab-side__face">
        <AgentAvatar agentId={r.agent.id} name={r.name} size="lg" />
      </span>
      <RowWords row={r} line={r.line ?? (r.agent.role?.trim() || null)} nameClass="lab-side__doug-name" />
    </Link>
  );
}

type PersonShown = NonNullable<ReturnType<typeof usePersonPresence>>["presence"];

/**
 * A row's face: the agent's, the person's, or the group's photo or a round "#". A dot only where it tells what the
 * face doesn't (the owner, 8 December 2026): an agent's bot shows its own state, so it carries none, and a person's
 * shows while they are around (online, away, busy, out of office), never a hollow ring for being offline.
 */
function rowFace(r: Row, person: PersonShown | null): ReactNode {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="md" />
  ) : r.member ? (
    <Avatar
      name={r.name}
      size="md"
      imageUrl={r.member.image}
      presence={person === "offline" || person === "hidden" ? null : person}
    />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={44} className="lab-side__group-face" />
  ) : (
    // A group with no photo of its own: a round "#", never a boxed icon nor its name's first letter, which reads as a
    // person's (`GROUP_MARK`).
    <Avatar name={r.name} initials={GROUP_MARK} size="md" className="lab-side__group-face" />
  );
}

/**
 * A finger held on something that has a menu and no "…" to open it (a pinned face): after the kit's hold
 * (`TIP_HOLD_MS`, a finger that moved past `TIP_HOLD_SLOP` is scrolling) the menu opens where the finger is, and the
 * tap that ends that press opens nothing. A mouse has its right click and the keys their menu key (`entityMenu`).
 */
function useHoldMenu(build: () => MenuEntry[]) {
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const held = useRef(false);
  const end = useCallback(() => {
    clearTimeout(press.current?.timer);
    press.current = null;
  }, []);
  useEffect(() => end, [end]);
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      held.current = false;
      end();
      if (e.pointerType !== "touch") return;
      const { clientX: x, clientY: y } = e;
      press.current = {
        x,
        y,
        timer: setTimeout(() => {
          press.current = null;
          held.current = true;
          openContextMenu(x, y, build());
        }, TIP_HOLD_MS),
      };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const at = press.current;
      if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > TIP_HOLD_SLOP) end();
    },
    onPointerUp: end,
    onPointerCancel: end,
    onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
      if (!held.current) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
    /** Android answers a held finger with the page's own menu: ours is the one that opens. */
    holdsMenu: () => press.current !== null || held.current,
  };
}

/**
 * What the person pinned, a strip of faces under the Doug (the owner, 8 December 2026): out of the list, each face
 * opening its conversation, its unread count on its corner, the open one on the list's plate, its name under it on
 * hover or the keys' focus (`RailLabel`). A face has no "…": its menu (unpin, a place to the left or the right,
 * category) opens on a right click, the menu key or a finger held on it. The arrows move between the faces. A mouse
 * moves them by hand (`side-drag.ts`): along the strip to another place, down onto the list to take one off, and a
 * row of the list up onto the strip to pin it there. With nothing pinned the strip is still there, out of sight
 * (`data-empty`), for that row to land on.
 */
const PinnedStrip = memo(
  PinnedStripView,
  (a, b) =>
    a.onPrefetch === b.onPrefetch &&
    a.entries === b.entries &&
    a.rows.length === b.rows.length &&
    a.rows.every((r, i) => {
      const other = b.rows[i];
      return other !== undefined && sameRowLook(r, other);
    }),
);

function PinnedStripView({
  rows,
  onPrefetch,
  entries,
}: {
  rows: Row[];
  onPrefetch: (channelId: string) => void;
  /** A face's menu, asked for when it opens. */
  entries: (r: Row) => MenuEntry[];
}) {
  const { t } = useTranslation();
  const stripRef = useRef<HTMLUListElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const faces = [...e.currentTarget.querySelectorAll<HTMLElement>(".lab-side__pin")];
    const at = faces.indexOf(document.activeElement as HTMLElement);
    const to = STRIP_KEYS[e.key]?.(at, faces.length);
    if (to === undefined || at < 0) return;
    e.preventDefault();
    faces[Math.max(0, Math.min(faces.length - 1, to))]?.focus();
  };
  return (
    <>
      <ul
        ref={stripRef}
        className="lab-side__pins"
        aria-label={t("lab.pinned")}
        data-empty={rows.length === 0 || undefined}
        onKeyDown={move}
      >
        {rows.map((r) => (
          <PinnedFace key={r.key} row={r} onPrefetch={onPrefetch} entries={entries} />
        ))}
      </ul>
      <RailLabel rail={stripRef} side="below" />
    </>
  );
}

/** The strip's keys: where each sends the focus, from the face it is on among how many. */
const STRIP_KEYS: Record<string, (at: number, count: number) => number> = {
  ArrowRight: (at) => at + 1,
  ArrowLeft: (at) => at - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** One pinned conversation: its face, which opens it. */
function PinnedFace({
  row: r,
  onPrefetch,
  entries,
}: {
  row: Row;
  onPrefetch: (channelId: string) => void;
  entries: (r: Row) => MenuEntry[];
}) {
  const { org } = useOrg();
  const personShown = usePersonPresence(r.member?.userId ?? null);
  const menu = entityMenu(() => entries(r));
  const { holdsMenu, ...hold } = useHoldMenu(() => entries(r));
  const common = {
    className: "lab-side__pin",
    "data-unread": r.unread > 0,
    "aria-label": r.unread > 0 ? `${r.name} · ${badgeCount(r.unread)}` : r.name,
    "data-rail-label": r.name,
    "data-no-tip": "",
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => r.channelId && markOpen(r.channelId),
    ...hold,
    onKeyDown: menu.onKeyDown,
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      if (holdsMenu()) return e.preventDefault();
      menu.onContextMenu(e);
    },
  };
  const face = <FaceWithCount row={r} face={rowFace(r, personShown?.presence ?? null)} />;
  return (
    // `data-pin-key`: what a drag takes it by (`side-drag.ts`).
    <li data-pin-key={r.key}>
      {r.agent ? (
        <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
          {face}
        </Link>
      ) : r.member ? (
        <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
          {face}
        </Link>
      ) : (
        <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
          {face}
        </Link>
      )}
    </li>
  );
}

/**
 * The conversations collapsed (the owner, 28 November 2026: the sidebar's toggle and its edge shrink it to a rail
 * instead of hiding it): one column of faces, the Doug first, each with its unread count, its name beside it on hover
 * (`RailLabel`), the chosen one on the list's plate; a quiet "+" at the foot, as the open sidebar's. No face of the
 * person nor settings: the pages' rail on the right has both. The arrows move between the faces.
 */
function ConversationsRail({
  doug,
  rows,
  loading,
  onExpand,
  onPrefetch,
  createItems,
  creating,
}: {
  doug: Row | null;
  rows: Row[];
  loading: boolean;
  onExpand: () => void;
  onPrefetch: (channelId: string) => void;
  createItems: ReactNode[];
  creating: ReactNode;
}) {
  const { t } = useTranslation();
  const navRef = useRef<HTMLElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const faces = [...e.currentTarget.querySelectorAll<HTMLElement>(".lab-side__rail-face")];
    const at = faces.indexOf(document.activeElement as HTMLElement);
    const to = RAIL_KEYS[e.key]?.(at, faces.length);
    if (to === undefined || at < 0) return;
    e.preventDefault();
    faces[Math.max(0, Math.min(faces.length - 1, to))]?.focus();
  };
  return (
    <nav ref={navRef} className="sidebar lab-side lab-side--rail" aria-label={t("shell.nav")}>
      <Button
        variant="ghost"
        iconOnly
        icon="sidebar"
        className="lab-side__rail-toggle"
        data-sidebar-toggle=""
        aria-label={t("shell.expandNav")}
        data-rail-label={t("shell.expandNav")}
        data-no-tip=""
        onClick={onExpand}
      />
      <ul className="lab-side__rail-list" onKeyDown={move}>
        {loading &&
          GHOST_NAMES.map((name) => (
            <li key={name} className="lab-side__rail-ghost">
              <Skeleton shape="circle" width={44} height={44} />
            </li>
          ))}
        {doug && <RailFace row={doug} onPrefetch={onPrefetch} />}
        {doug && rows.length > 0 && <li aria-hidden="true" className="lab-side__rail-divider" />}
        {rows.map((r) => (
          <RailFace key={r.key} row={r} onPrefetch={onPrefetch} />
        ))}
      </ul>
      <Menu
        align="end"
        side="right"
        label={t("lab.new")}
        trigger={
          <Button
            variant="ghost"
            iconOnly
            icon="plus"
            className="lab-side__new lab-side__rail-new"
            aria-label={t("lab.new")}
            data-rail-label={t("lab.new")}
            data-no-tip=""
          />
        }
      >
        {createItems}
      </Menu>
      {creating}
      <RailLabel rail={navRef} side="right" />
    </nav>
  );
}

/** The rail's keys: where each sends the focus, from the face it is on among how many. */
const RAIL_KEYS: Record<string, (at: number, count: number) => number> = {
  ArrowDown: (at) => at + 1,
  ArrowUp: (at) => at - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** One conversation on the rail: its face, which opens it. */
function RailFace({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
  const { org } = useOrg();
  const personShown = usePersonPresence(r.member?.userId ?? null);
  const common = {
    className: "lab-side__rail-face",
    "data-unread": r.unread > 0,
    "aria-label": r.unread > 0 ? `${r.name} · ${badgeCount(r.unread)}` : r.name,
    "data-rail-label": r.name,
    "data-no-tip": "",
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => r.channelId && markOpen(r.channelId),
  };
  const face = <FaceWithCount row={r} face={rowFace(r, personShown?.presence ?? null)} />;
  return (
    <li>
      {r.agent ? (
        <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
          {face}
        </Link>
      ) : r.member ? (
        <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
          {face}
        </Link>
      ) : (
        <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
          {face}
        </Link>
      )}
    </li>
  );
}

const ConversationRow = memo(
  ConversationRowView,
  (a, b) => a.menu === b.menu && a.entries === b.entries && a.onPrefetch === b.onPrefetch && sameRowLook(a.row, b.row),
);

/** A row's menu, drawn when it opens (`Menu` mounts its content then). */
function RowMenu({ row, render }: { row: Row; render: (r: Row) => ReactNode }) {
  return <>{render(row)}</>;
}

function ConversationRowView({
  row: r,
  menu,
  entries,
  onPrefetch,
}: {
  row: Row;
  /** Its items, asked for when the menu opens. */
  menu: (r: Row) => ReactNode;
  /** The same menu for a right click and the menu key, as a pinned face's. */
  entries: (r: Row) => MenuEntry[];
  onPrefetch: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const agentShown = useAgentPresence(r.agent?.id ?? null);
  const personShown = usePersonPresence(r.member?.userId ?? null);
  const presence = r.agent ? agentShown?.presence : r.member ? personShown?.presence : undefined;
  // With nothing said yet: an agent's role, whole (no tag beside its name), else how they are.
  const line = r.line ?? (r.agent?.role?.trim() || (presence ? t(`presence.${presence}`) : null));
  const common = {
    className: "lab-side__row",
    "data-unread": r.unread > 0,
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => r.channelId && markOpen(r.channelId),
    ...entityMenu(() => entries(r)),
  };
  const body = (
    <>
      <span className="lab-side__face">{rowFace(r, personShown?.presence ?? null)}</span>
      <RowWords row={r} line={line} />
    </>
  );
  const link = r.agent ? (
    <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
      {body}
    </Link>
  ) : r.member ? (
    <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
      {body}
    </Link>
  ) : (
    <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
      {body}
    </Link>
  );
  return (
    // `data-row-key`: what a drag takes it by, up onto the pinned (`side-drag.ts`).
    <li className="lab-side__item" data-row-key={r.key}>
      {link}
      <Menu
        align="end"
        label={r.name}
        trigger={
          <button
            type="button"
            className="lab-side__more lab-side__row-more"
            aria-label={t("lab.rowOptions", { name: r.name })}
            title={t("lab.rowOptions", { name: r.name })}
          >
            <Icon name="more" size={16} />
          </button>
        }
      >
        <RowMenu row={r} render={menu} />
      </Menu>
    </li>
  );
}

/** A page of the rail: where it opens, its icon, its name, and how many wait in it. */
interface RailPage {
  id: string;
  to: string;
  search?: Record<string, string>;
  icon: IconName;
  /** Path parameters besides the workspace's (Apps: `section`). */
  params?: Record<string, string>;
  /** A brand's own mark in place of the icon (WhatsApp's logo). */
  mark?: ReactNode;
  label: string;
  count?: number;
  /** What the screen reader hears when it says more than "label · count" (Revisão: what waits, of each kind). */
  aria?: string;
}

/**
 * The slim rail of pages, right of the page, or a row at the foot of the phone's drawer (`inline`). Few, well chosen,
 * as the full app's dock was: Início, Revisão and Portal where the workspace has them, Arquivos and Time; "…" holds the
 * rest of the pages, Apps, Ajuda and the other workspaces. Below: the notifications, the person's AI plans
 * (`RailUsage`) and their face. The icons stand straight on the window's ground, no pill around either group
 * (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08).
 */
export function PageRail({ inline = false }: { inline?: boolean }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const compact = useMediaQuery(COMPACT_QUERY);
  const hiddenTools = useHiddenTools();
  const shown = (id: string) => !hiddenTools.includes(id);
  const portalOn = usePortalOn();
  const mediaOn = useMediaOn();
  const localAppsOn = useLocalAppsOn();
  const reviews = useVideoReviews(orgId);
  const reviewWords = useReviewWords();
  const localAppsWords = useLocalAppsWords();
  const marketplaceWords = useMarketplaceWords();
  // Revisão holds materials and decisions (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-27): its dot is both.
  const inReview = (reviews.data ?? []).filter((r) => r.status === "in_review").length;
  const decisions = useDecisionsCount() ?? 0;
  const reviewWaits = [
    inReview > 0 ? t("lab.review.waitingMaterials", { count: inReview }) : "",
    decisions > 0 ? t("lab.review.waitingDecisions", { count: decisions }) : "",
  ].filter(Boolean);
  const whatsapp = useWhatsApp(orgId).data;
  const whatsappHere = whatsappShown(whatsapp) && shown("whatsapp");
  const whatsappCount = whatsappHere ? whatsappWaiting(whatsapp) : 0;
  const unread = useNotificationCount(orgId).data?.unread ?? 0;
  const railChoice = useSidebarView(orgId).rail;
  const [customizing, setCustomizing] = useState(false);
  // Novidades (docs/adr/doug-0166-novidades.md): what changed, under "…", with a dot on "…" while some is unseen.
  const [showingUpdates, setShowingUpdates] = useState(false);
  const updates = useUnseenUpdates();
  const updatesWords = useUpdatesWords();
  const railRef = useRef<HTMLElement>(null);
  const mainGroupRef = useRef<HTMLDivElement>(null);
  const endGroupRef = useRef<HTMLDivElement>(null);
  const railSelector = '.lab-rail__button[data-status="active"], .lab-rail__button[aria-expanded="true"]';
  const mainLens = useSlidingIndicator(mainGroupRef, railSelector, "y", !inline && !compact, [
    hiddenTools.length,
    portalOn,
    whatsappHere,
    railChoice?.join(),
  ]);
  const endLens = useSlidingIndicator(endGroupRef, railSelector, "y", !inline && !compact, [unread]);
  if (!inline && compact) return null;

  const page = (id: string, to: string, icon: IconName, label: string, count?: number): RailPage[] =>
    shown(id) ? [{ id, to, icon, label, ...(count ? { count } : {}) }] : [];
  // Every page here in `RAIL_PAGES`' order; the person's choice puts each on the bar or under "…" (doug-0045's
  // addendum of 2026-12-08). The owner, 27 November 2026, for the default: Tarefas, WhatsApp and Apps on the rail,
  // Drive and Equipe under "…".
  const allPages: RailPage[] = [
    { id: "home", to: "/org/$orgId/team", icon: "home", label: t("shell.home") },
    ...(reviews.isSuccess
      ? page("review", "/org/$orgId/review", "video", reviewWords.title, inReview + decisions).map((p) => ({
          ...p,
          ...(reviewWaits.length > 0 ? { aria: `${p.label} · ${reviewWaits.join(", ")}` } : {}),
        }))
      : []),
    ...(portalOn ? page("portal", "/org/$orgId/portal", "approve", t("shell.portal")) : []),
    ...page("issues", "/org/$orgId/issues", "issues", t("shell.issues")),
    ...(whatsappHere
      ? [
          {
            id: "whatsapp",
            to: "/org/$orgId/whatsapp",
            icon: "phone" as const,
            mark: <WhatsAppMark size={20} />,
            label: "WhatsApp",
            ...(whatsappCount > 0 ? { count: whatsappCount } : {}),
          },
        ]
      : []),
    ...page("marketplace", "/org/$orgId/marketplace", "store", marketplaceWords.title),
    {
      id: "apps",
      to: "/org/$orgId/settings/$section",
      params: { section: "connectors" },
      icon: "plug",
      label: t("lab.apps"),
    },
    ...page("drive", "/org/$orgId/drive", "drive", t("shell.drive")),
    ...page("team", "/org/$orgId/team", "agent", t("shell.team")),
    ...page("routines", "/org/$orgId/routines", "routines", t("shell.routines")),
    { id: "memory", to: "/org/$orgId/memory", icon: "book", label: t("lab.memory") },
    { id: "usage", to: "/org/$orgId/settings/usage", icon: "chart", label: t("lab.usage") },
    ...page("calendar", "/org/$orgId/calendar", "calendar", t("shell.calendar")),
    // Reuniões (docs/adr/doug-0127-meetings-hub.md): the agenda and transcripts of the calls, beside the calendar.
    ...page("calendar", "/org/$orgId/meetings", "video", "Reuniões").map((p) => ({ ...p, id: "meetings" })),
    ...page("dashboards", "/org/$orgId/dashboards", "chart", t("shell.dashboards")),
    ...(localAppsOn ? page("localApps", "/org/$orgId/apps", "layers", localAppsWords.title) : []),
    ...(mediaOn ? page("media", "/org/$orgId/media", "image", t("shell.media")) : []),
  ];
  const { bar: pages, more } = railSplit(allPages, railChoice);
  const others = me.organizations.length - 1;
  const go = (to: string, params: Record<string, string> = {}) =>
    void navigate({ to, params: { orgId, ...params } } as never);

  return (
    <nav ref={railRef} className={cx("lab-rail", inline && "lab-rail--inline")} aria-label={t("lab.pages")}>
      {!inline && <RailLabel rail={railRef} />}
      <div ref={mainGroupRef} className="lab-rail__group" data-has-lens={(!inline && mainLens.active) || undefined}>
        {!inline && <RailLens lens={mainLens} />}
        {pages.map((p) => (
          <Link
            key={p.id}
            to={p.to}
            params={{ orgId, ...p.params }}
            className="lab-rail__button"
            aria-label={p.aria ?? (p.count ? `${p.label} · ${p.count}` : p.label)}
            data-rail-label={p.label}
            data-no-tip=""
          >
            {p.mark ?? <Icon name={p.icon} />}
            {p.count ? <span className="lab-rail__dot" aria-hidden="true" /> : null}
          </Link>
        ))}
        <Menu
          side={inline ? "top" : "left"}
          align={inline ? "end" : "start"}
          label={t("shell.more")}
          className="profile-menu"
          trigger={
            <button
              type="button"
              className="lab-rail__button"
              aria-label={t("shell.more")}
              data-rail-label={t("shell.more")}
              data-no-tip=""
            >
              <Icon name="more" />
              {updates.unseen > 0 && <span className="lab-rail__dot" aria-hidden="true" />}
            </button>
          }
        >
          {more.map((p) => (
            <MenuItem key={p.id} icon={p.icon} onSelect={() => go(p.to, p.params)}>
              {p.label}
            </MenuItem>
          ))}
          {more.length > 0 && <MenuSeparator />}
          <MenuItem icon="edit" onSelect={() => setCustomizing(true)}>
            {t("shell.customizeSidebar")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon="news"
            hint={updates.unseen > 0 ? String(updates.unseen) : undefined}
            onSelect={() => {
              setShowingUpdates(true);
              updates.markSeen();
            }}
          >
            {updatesWords.title}
          </MenuItem>
          <MenuItem icon="question" onSelect={() => go("/org/$orgId/settings/$section", { section: "support" })}>
            {t("lab.help")}
          </MenuItem>
          {others > 0 && (
            <MenuSub icon="layers" label={t("shell.yourWorkspaces")}>
              <MenuWorkspaces />
            </MenuSub>
          )}
        </Menu>
      </div>
      {/* Doug Wallet's balance right above the foot's buttons, outside their group (the owner, 4 December 2026). */}
      <RailWallet inline={inline} />
      <div
        ref={endGroupRef}
        className="lab-rail__group lab-rail__end"
        data-has-lens={(!inline && endLens.active) || undefined}
      >
        {!inline && <RailLens lens={endLens} />}
        {/* From the top: the usage of every AI connected, Configurações, the notifications, the face (the owner, 27
            November 2026). */}
        <RailUsage />
        {/* Configurações between the usage and the notifications (the owner, 27 November 2026). */}
        <Link
          to="/org/$orgId/settings"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={t("shell.settings")}
          data-rail-label={t("shell.settings")}
          data-no-tip=""
        >
          <Icon name="cog" />
        </Link>
        <Link
          to="/org/$orgId/notifications"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={unread > 0 ? t("shell.unreadNotifications", { count: unread }) : t("shell.notifications")}
          data-rail-label={t("shell.notifications")}
          data-no-tip=""
        >
          <Icon name="bell" />
          {unread > 0 && <CountBadge className="lab-rail__count">{badgeCount(unread)}</CountBadge>}
        </Link>
        <AccountMenu face />
      </div>
      {showingUpdates && <UpdatesPanel orgId={orgId} onClose={() => setShowingUpdates(false)} />}
      {customizing && <RailSetupDialog orgId={orgId} pages={allPages} onClose={() => setCustomizing(false)} />}
    </nav>
  );
}

function RailLens({ lens }: { lens: { active: boolean; pos: number; size: number; glide: boolean } }) {
  return (
    <span
      aria-hidden="true"
      className="lab-rail__lens"
      data-active={lens.active || undefined}
      data-glide={lens.glide || undefined}
      style={
        lens.active
          ? ({
              "--lens-y": `${lens.pos}px`,
              "--lens-h": `${lens.size}px`,
            } as CSSProperties)
          : undefined
      }
    />
  );
}

/**
 * The page's name beside the rail while the pointer is on one of its buttons (or the keyboard's focus): a silver pill
 * that slides in from the rail and, moving to another button, glides along to it instead of blinking. On the body,
 * since the rail clips what leaves it; a touch shows none (the label is the button's `aria-label` anyway).
 */
type RailTip = { label: string; top: number; x: number; glide: boolean; on: boolean };

/**
 * `left`: the pages' rail, its label on its left; `right`: the conversations' rail, on its right; `below`: the strip
 * of pinned faces, its label under the face and on its middle. What it names (`data-rail-label`) carries `data-no-tip`
 * too: the name is said once, here, never again by the kit's tip over the same button (ui-polish rule 72).
 */
function RailLabel({
  rail,
  side = "left",
}: {
  rail: RefObject<HTMLElement | null>;
  side?: "left" | "right" | "below";
}) {
  // Always on the page, hidden until wanted, so its first showing slides in too.
  const [tip, setTip] = useState<RailTip>({ label: "", top: 0, x: 0, glide: false, on: false });
  const pill = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const nav = rail.current;
    if (!nav) return;
    let shown = false;
    const show = (target: EventTarget | null) => {
      const button = target instanceof Element ? target.closest<HTMLElement>("[data-rail-label]") : null;
      // While a face is held (`side-drag.ts`) the label under it says what letting go does: no name beside it.
      if (document.body.classList.contains("lab-side-dragging")) return hide();
      if (!button || !nav.contains(button) || button.getAttribute("aria-expanded") === "true") return hide();
      const box = button.getBoundingClientRect();
      const label = button.dataset.railLabel ?? "";
      setTip(
        side === "below"
          ? // `top` is the pill's middle (its 32 of height): `TIP_GAP` under the face.
            { label, top: box.bottom + TIP_GAP + 16, x: box.left + box.width / 2, glide: shown, on: true }
          : {
              label,
              top: box.top + box.height / 2,
              x: side === "right" ? box.right + 12 : window.innerWidth - box.left + 12,
              glide: shown,
              on: true,
            },
      );
      shown = true;
    };
    const hide = () => {
      shown = false;
      setTip((now) => (now.on ? { ...now, glide: false, on: false } : now));
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "mouse") show(e.target);
    };
    // The keyboard's focus only: a click focuses too, and the label should go with the click.
    const focus = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.matches(":focus-visible")) show(e.target);
    };
    nav.addEventListener("pointerover", over);
    nav.addEventListener("pointerleave", hide);
    nav.addEventListener("pointerdown", hide);
    nav.addEventListener("focusin", focus);
    nav.addEventListener("focusout", hide);
    window.addEventListener("scroll", hide, true);
    return () => {
      nav.removeEventListener("pointerover", over);
      nav.removeEventListener("pointerleave", hide);
      nav.removeEventListener("pointerdown", hide);
      nav.removeEventListener("focusin", focus);
      nav.removeEventListener("focusout", hide);
      window.removeEventListener("scroll", hide, true);
    };
  }, [rail, side]);
  // Under a face the pill stands on the face's middle, moved along only as far as it takes to stay `EDGE_ROOM` inside
  // the window: set here, once its new words are laid out, so its width is the one it will show.
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again when its words change, since its width does.
  useLayoutEffect(() => {
    const el = pill.current;
    if (side !== "below" || !el) return;
    const width = el.offsetWidth;
    el.style.left = `${Math.max(EDGE_ROOM, Math.min(tip.x - width / 2, window.innerWidth - EDGE_ROOM - width))}px`;
  }, [side, tip.x, tip.label]);
  const at = side === "below" ? {} : { [side === "right" ? "left" : "right"]: tip.x };
  return createPortal(
    <span
      ref={pill}
      className="lab-rail-label"
      aria-hidden="true"
      data-side={side}
      data-shown={tip.on ? "" : undefined}
      data-glide={tip.glide ? "" : undefined}
      style={{ "--tip-y": `${tip.top}px`, ...at } as CSSProperties}
    >
      {tip.label}
    </span>,
    document.body,
  );
}
