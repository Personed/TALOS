import type {
  Agent,
  AgentGroup,
  AgentSort,
  Channel,
  ChannelCategory,
  Member,
  SidebarSection as SectionKey,
  SidebarItem,
} from "@talos/client";
import {
  agentStateIn,
  agentWorkingIn,
  MISSIONS_WAITING_COUNT,
  RECENT_PREFETCH,
  runningAgents,
  useAgentGroups,
  useAgentStatuses,
  useAiStatus,
  useArchivedChannels,
  useChannelCategories,
  useChannels,
  useConnections,
  useCreateChannelCategory,
  useDeleteChannelCategory,
  useDms,
  useMachineOutages,
  useMissionList,
  useNotificationCount,
  useOverview,
  usePlaceChannel,
  usePlaceChannelCategory,
  usePortalOverview,
  usePrefetchMessages,
  usePrefetchRecent,
  useSidebarItems,
  useSkills,
  useTasksUnread,
} from "@talos/client";
import { agentSections, groupOf } from "@talos/client/lib/agent-groups";
import { conversationWork, WORK_TICK_MS, workLine } from "@talos/client/lib/agent-work";
import {
  audienceChip,
  audienceNames,
  audienceNotice,
  canTalk,
  hiddenAgentIds,
  listsAllAgents,
  managesAgent,
  opensDm,
} from "@talos/client/lib/audience";
import { channelTitle } from "@talos/client/lib/channel-name";
import { workspaceNotes } from "@talos/client/lib/deletion";
import { ErrorBoundary } from "@talos/client/lib/error-boundary";
import { errorText } from "@talos/client/lib/errors";
import { formatTime, upperFirst } from "@talos/client/lib/format";
import { previewBody } from "@talos/client/lib/message-body";
import { aiStateOf } from "@talos/client/lib/no-ai";
import { waitingAgents } from "@talos/client/lib/outages";
import { can, makesAgents, managesChannel } from "@talos/client/lib/permissions";
import { settingsSectionNameKey } from "@talos/client/lib/personal-view";
import { clientRoomOf, groupsAreClients } from "@talos/client/lib/portal";
import { agentFaceWord, isOutOfOffice } from "@talos/client/lib/presence";
import { recentDms } from "@talos/client/lib/recent";
import { isRightHand, rightHandSeenKey } from "@talos/client/lib/right-hand";
import { SERVER_PLACE_ICON } from "@talos/client/lib/server";
import { shownName } from "@talos/client/lib/shown-name";
import { inSidebarList, sidebarItemOrder, sidebarPlace } from "@talos/client/lib/sidebar-items";
import { AGENT_SORTS, sortAgents, splitPinned } from "@talos/client/lib/sidebar-view";
import { showsAdvanced } from "@talos/client/lib/simple-mode";
import { badgeCount, looksUnread } from "@talos/client/lib/unread";
import { isPersonal, modeKey } from "@talos/client/lib/workspace-mode";
import {
  type AgentColor,
  Avatar,
  agentGradient,
  Button,
  brandName,
  CountBadge,
  CountChip,
  cx,
  Icon,
  type IconName,
  Kbd,
  Logo,
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuOverlay,
  MenuOverlayGroup,
  MenuOverlayItem,
  MenuOverlaySeparator,
  MenuRadioGroup,
  MenuSeparator,
  modKey,
  OPEN_LAYER,
  PixelSpinner,
  Popover,
  RoleMark,
  Skeleton,
  SkeletonGroup,
  selectionSkyUrl,
  subscribeBrand,
} from "@talos/ui";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  type CSSProperties,
  type DragEvent,
  Fragment,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { useDirectory } from "@/hooks/useDirectory";
import { agentLine, personLine, useAgentPresence, usePersonPresence } from "@/hooks/usePresence";
import { useServerPlace } from "@/hooks/useServerPlace";
import { useSidebarPins } from "@/hooks/useSidebarPins";
import { type SectionId, useSidebarSections } from "@/hooks/useSidebarSections";
import { useUnreadTitle } from "@/hooks/useUnreadTitle";
import { useWorkspaceGroups } from "@/hooks/useWorkspaceGroups";
import { switchAccount } from "@/lib/accounts";
import { useAfterBoot } from "@/lib/after-boot";
import { requestAgentPanel } from "@/lib/agent-panel-ask";
import { requestChannelDetails } from "@/lib/channel-details";
import type { MenuEntry } from "@/lib/context-menu";
import { inDesktopApp, thisMac, useWarmDesktopDmRoutes } from "@/lib/desktop";
import { entityMenu } from "@/lib/entity-menu";
import { markOpen } from "@/lib/perf";
import { useKeepWithNext, useScrollEdges } from "@/lib/scroll-edges";
import { rightHandSeen } from "@/lib/storage";
import { useToast } from "@/lib/toast";
import { offersNewWorkspace } from "@/lib/workspaces";
import type { SettingsSection } from "@/pages/settings-sections";
import { useStreams } from "@/realtime/context";
import { type AccountActions, AccountMenu, accountAlone, groupKey, MenuWorkspaces } from "./AccountMenu";
import { AgentAvatar } from "./AgentAvatar";
import { AgentDoingLine } from "./AgentDoingLine";
import {
  DeleteGroupDialog,
  type GroupDialogFor,
  GroupMenu,
  GroupNameDialog,
  useAgentDrag,
  useGroupEntries,
  useMoveAgent,
} from "./AgentGroups";
import { AgentWorkLine } from "./AgentWorkLine";
import { AgoraButton } from "./Agora";
import { ArchivedChannelsDialog } from "./ArchivedChannelsDialog";
import { MoveChannelDialog, NewCategoryDialog, RenameCategoryDialog } from "./ChannelCategoryDialogs";
import { MenuEntries } from "./DesktopMenus";
import { useAgentMenu, useChannelMenu, usePersonMenu } from "./entity-menus";
import { GroupsNameDialog } from "./GroupsNameDialog";
import { useInviteDialog } from "./invite/InviteDialog";
import { useNow } from "./missions/MissionBits";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "./NavDrawer";
import { NewChannelDialog } from "./NewChannelDialog";
import { useNewAgent } from "./new-agent/NewAgentDialog";
import { useOrg } from "./org-context";
import { PlacesNav } from "./Places";
import { ChannelPhoto, MyFace, OrgMark } from "./ProfilePhoto";
import { ServerUpdateButton } from "./ServerUpdate";
import { sectionName, useSectionOrder } from "./SidebarOrder";
import {
  SIDEBAR_TOOLS,
  SidebarSetupDialog,
  ToolList,
  toolsHere,
  useHiddenTools,
  useMediaOn,
  usePortalOn,
  useTeamFirst,
} from "./SidebarSetup";
import { AgentGlow, AgentTrail, colorOf, WorkspaceSky } from "./Sky";
import {
  askSidebarRoom,
  closeTabletSidebar,
  NEW_CHANNEL_EVENT,
  onSidebarChange,
  openPalette,
  sidebarHandToggles,
  TABLET_QUERY,
  toggleSidebar,
  useSidebarCollapsed,
} from "./shell-events";
import { announceSwitch, openElsewhere, SidebarMark, useWorkspaceLook, WorkspaceSwitcher } from "./WorkspaceSwitcher";

/** An agent's sky for its busy chip (`.sidebar__busy`): both themes, the CSS picks one. */
const selectionSky = (color: AgentColor) =>
  ({ "--sel-sky": selectionSkyUrl(color), "--sel-sky-dark": selectionSkyUrl(color, true) }) as CSSProperties;

/** Sidebar rows loading: an icon (or avatar) and a name bar, at the real row height. */
function SidebarSkeleton({ count, avatar, label }: { count: number; avatar?: boolean; label: string }) {
  return (
    <SkeletonGroup label={label}>
      {Array.from({ length: count }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholders
        <span key={i} className="sidebar__item sidebar__item--skeleton">
          <Skeleton shape={avatar ? "square" : "block"} width={avatar ? 28 : 16} height={avatar ? 28 : 16} />
          <Skeleton width={[96, 72, 112][i % 3]} />
        </span>
      ))}
    </SkeletonGroup>
  );
}

import { ClientFaces, UnshownRow, unshownRow } from "./sidebar-helpers";

// Doug: these live in shell-events.ts, so the shell can use them without loading the sidebar (see there).
export {
  askSidebarRoom,
  ClientFaces,
  closeTabletSidebar,
  NEW_CHANNEL_EVENT,
  onSidebarChange,
  sidebarHandToggles,
  TABLET_QUERY,
  toggleSidebar,
  unshownRow,
  useSidebarCollapsed,
};

/**
 * On the icon rail every channel would be the same "#": its initials instead ("eng-backend" → "Eb",
 * "general" → "Ge"), so the rail still reads which is which.
 */
export function channelInitials(name: string) {
  const words = name
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((w) => Array.from(w));
  const letters = (words.length > 1 ? [words[0]?.[0], words[1]?.[0]] : (words[0] ?? []).slice(0, 2)).join("");
  return letters.charAt(0).toUpperCase() + letters.slice(1).toLowerCase();
}

/**
 * The workspace sidebar. A personal workspace (ADR 0159) has the person on top (their menu, the bell and the collapse
 * beside it), Go to… as the list's first row and no foot; what sits in sight changes, never what can be reached.
 */
export function Sidebar() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const personal = isPersonal(org);
  const dir = useDirectory(orgId);
  // No one else is a member (yet, or while the list loads): a personal workspace then lists no people and no #general.
  const alone = !dir.members.some((m) => m.userId !== me.user.id);
  const channels = useChannels(orgId);
  const overview = useOverview(orgId);
  // A new channel: `true` with no category, or the category whose + opened it.
  const [creatingChannel, setCreatingChannel] = useState<boolean | string>(false);
  // A new category: empty, or with the channel whose menu asked for it.
  const [newCategory, setNewCategory] = useState<{ withChannel?: string } | null>(null);
  // Archived channels this person may bring back: "Canais arquivados" in Canais' + while there are some.
  const archivedChannels = useArchivedChannels(orgId).data ?? [];
  const [showArchived, setShowArchived] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const navigate = useNavigate();
  const onProposals = useRouterState({ select: (r) => r.location.pathname.endsWith("/proposals") });
  const onApprovals = useRouterState({ select: (r) => r.location.pathname.endsWith("/approvals") });
  useEffect(() => {
    const open = () => setCreatingChannel(true);
    window.addEventListener(NEW_CHANNEL_EVENT, open);
    return () => window.removeEventListener(NEW_CHANNEL_EVENT, open);
  }, []);
  const proposalsWaiting = overview.data?.proposalsWaitingForMe ?? 0;
  // The bell: unread notifications (live through `notification.counts`); the badge bumps when one arrives.
  const notificationCount = useNotificationCount(orgId).data;
  const unreadNotifications = notificationCount?.unread ?? 0;
  const lastUnread = useRef(unreadNotifications);
  const [bumps, setBumps] = useState(0);
  useEffect(() => {
    if (unreadNotifications > lastUnread.current) setBumps((b) => b + 1);
    lastUnread.current = unreadNotifications;
  }, [unreadNotifications]);
  // Tarefas: how many open missions wait for me (the server counts: a decision, a review, a suggestion…). Missions
  // live with the tasks (ADR doug-0018).
  const missionList = useMissionList(orgId, MISSIONS_WAITING_COUNT);
  const missionsWaiting = missionList.data?.counts.waitingYou ?? 0;
  // Tarefas: bold for a reply I haven't read in a task's conversation, red for a mention of me there, as a channel.
  const { unread: unreadTasks, mentions: taskMentions } = useTasksUnread(orgId);
  // The tools on top, each where I put it (the rest in More); one there "when there's something" while its count is.
  const sidebarItems = useSidebarItems(orgId).data;
  // Proposals are a tab of Aprovações and count there, unless the person gave them a row of their own.
  const proposalsRow = inSidebarList(sidebarPlace(sidebarItems, "proposals", personal), proposalsWaiting);
  const pending = (overview.data?.approvalsWaitingForMe ?? 0) + (proposalsRow ? 0 : proposalsWaiting);
  // One entry for all of it (ADR 0172 addendum): Aprovações is a tab of "Esperando você", so its count joins this
  // one. An approval I may decide is in both lists and counts once: the approvals, plus what else waits (a question,
  // a secret, a device). Until that list loads, the larger of the two counts.
  // The same count as the page's "Tudo", the home's widget and the phone's tab bar (`useDecisionsCount`).
  const waitingTotal = useDecisionsCount() ?? 0;
  const counts: Partial<Record<SidebarItem, number>> = {
    waiting: waitingTotal,
    approvals: pending,
    proposals: proposalsWaiting,
  };
  // The mode's defaults and order (ADR 0159): in a personal workspace, Routines and Drive in sight, the rest in More.
  // Portal is a tool only where the server has an approval portal (ADR 9001): elsewhere nothing lists it.
  // What an admin took out of the workspace (Settings › General) is gone for everyone, list and More alike.
  const hiddenTools = useHiddenTools();
  const toolOrder = toolsHere(sidebarItemOrder(personal), usePortalOn(), hiddenTools, useMediaOn());
  const listed = toolOrder.filter((id) => inSidebarList(sidebarPlace(sidebarItems, id, personal), counts[id] ?? 0));
  const inMore = toolOrder.filter((id) => !listed.includes(id));
  const moreBadge =
    (inMore.includes("waiting") ? waitingTotal : 0) +
    (!listed.includes("waiting") && !inMore.includes("waiting") && inMore.includes("approvals") ? pending : 0) +
    (!listed.includes("waiting") && inMore.includes("proposals") ? proposalsWaiting : 0) +
    (inMore.includes("issues") ? taskMentions + missionsWaiting : 0);
  const countOf = (id: SidebarItem) =>
    id === "waiting" && waitingTotal > 0 ? (
      <CountBadge aria-label={t("notifications.summaryWaiting", { count: waitingTotal })}>
        {badgeCount(waitingTotal)}
      </CountBadge>
    ) : id === "proposals" && proposalsWaiting > 0 ? (
      <CountBadge aria-label={t("shell.pendingProposals", { count: proposalsWaiting })}>{proposalsWaiting}</CountBadge>
    ) : id === "issues" && taskMentions > 0 ? (
      <UnreadCount count={taskMentions} mentions />
    ) : id === "issues" && missionsWaiting > 0 ? (
      // Missions are in Tarefas: the ones waiting for me as a neutral count, after a mention's red one.
      <CountChip
        className="sidebar__count"
        role="img"
        aria-label={t("shell.missionsWaiting", { count: missionsWaiting })}
      >
        {missionsWaiting}
      </CountChip>
    ) : null;
  // The name is on the row: only the rail, which hides it, says it on hover.
  const railTip = (id: SidebarItem | "home") => (rail ? t(`shell.${id}`) : undefined);
  const toolRow = (id: SidebarItem) => (
    <Link
      key={id}
      to={SIDEBAR_TOOLS[id].to}
      params={{ orgId }}
      className="sidebar__item"
      title={railTip(id)}
      data-unread={id === "issues" && unreadTasks > 0}
      // Aprovações and Propostas are tabs of "Esperando você": its row is the one lit on them.
      inactiveProps={
        id === "waiting" && (onApprovals || (onProposals && !proposalsRow)) ? { "data-status": "active" } : undefined
      }
    >
      <Icon name={SIDEBAR_TOOLS[id].icon} />
      <span className="sidebar__item-label">{t(`shell.${id}`)}</span>
      {countOf(id)}
    </Link>
  );
  // Agents waiting for an offline computer: "esperando" instead of anything "working".
  const outages = useMachineOutages(orgId);
  const waitingFor = useMemo(() => waitingAgents(outages.data), [outages.data]);
  // The agents' presence and lines (ADR 0084): the one place that polls them; every face reads the same list. Their
  // work for me, workspace-wide (the addendum of 2026-11-13): who works and who waits, wherever it runs.
  const agentStatuses = useAgentStatuses(orgId).data;
  const workKey = (agentStatuses ?? [])
    .flatMap((s) => (s.work ? [`${s.agentId}:${s.work.state}`] : []))
    .sort()
    .join();
  // The tab's title: "(3) TALOS", what the sidebar's numbers add up to (agents it doesn't list left out).
  const hiddenAgents = useMemo(() => hiddenAgentIds(org, dir.agents), [org, dir.agents]);
  useUnreadTitle(orgId, hiddenAgents);
  const dms = useDms(orgId);
  const dmChannels = new Set((dms.data ?? []).map((d) => d.channelId));
  // Hover or focus loads the conversation before the click.
  const prefetch = usePrefetchMessages(orgId);
  // …and the unread and latest ones once initial workspace UI has settled.
  const booted = useAfterBoot();
  usePrefetchRecent(orgId, inDesktopApp() ? 14 : RECENT_PREFETCH, { enabled: booted || inDesktopApp() });
  // The right hand (ADR 0137): the first row of AGENTES; outside its audience, none.
  const rightHand = dir.agents.find((a) => isRightHand(a) && a.canTalk !== false);
  const dmOf = new Map((dms.data ?? []).map((d) => [d.with.id, d]));
  const rightHandDm = rightHand ? dmOf.get(rightHand.id) : undefined;
  // New agent: one dialog for every way in (ADR 0164); outside the shell (a test's page), the full form.
  const newAgentDialog = useNewAgent();
  const newAgent = () =>
    newAgentDialog ? newAgentDialog.open() : void navigate({ to: "/org/$orgId/agents/new", params: { orgId } });
  const sections = useSidebarSections(me.user.id, orgId);
  // "Fixar no topo": a pinned channel sits on top of its section, above a thin line; a pinned agent joins the faces on
  // top. Agents and people otherwise go by their latest message alone (docs/adr/doug-0014-latest-first.md).
  const { view, setView, pins } = useSidebarPins();
  // "Mensagens diretas": the people I talked to or just opened a DM with, latest first (an agent's row in AGENTES is
  // its DM), a pinned one in its place with its mark.
  const directs = recentDms(dms.data ?? [], hiddenAgents).flatMap((d) => {
    const member = d.with.type === "person" ? dir.memberById.get(d.with.id) : undefined;
    return member ? [{ dm: d, member }] : [];
  });
  const firstAgentId = rightHand?.id ?? dir.agents.find((a) => canTalk(a) && !hiddenAgents.has(a.id))?.id;
  useWarmDesktopDmRoutes(orgId, firstAgentId, directs[0]?.member.userId);
  const directsUnread = directs.reduce((n, x) => n + x.dm.unread, 0);
  // When each agent's DM last spoke, for AGENTES' "latest message first".
  const lastActive = new Map<string, string>();
  for (const d of dms.data ?? [])
    if (d.with.type === "agent" && d.lastMessage) lastActive.set(d.with.id, d.lastMessage.createdAt);

  // Who works now: a run this tab hears, or the agents' list (work handed off in two agents' DM too). Who waits on
  // someone or is in line: a closed group still shows them.
  const busyKey = useStreams((st) => [...runningAgents(st)].sort().join());
  const { busy, waits } = useMemo(() => {
    const work = workKey ? workKey.split(",").map((w) => w.split(":") as [string, string]) : [];
    return {
      busy: new Set([
        ...(busyKey ? busyKey.split(",") : []),
        ...work.flatMap(([id, s]) => (s === "working" ? [id] : [])),
      ]),
      waits: new Set(work.flatMap(([id, s]) => (s === "working" ? [] : [id]))),
    };
  }, [busyKey, workKey]);
  // Narrow screens: the sidebar is a drawer (id, open state, close on link / swipe).
  const drawer = useNavDrawer();
  // Desktop: the person can shrink the sidebar to an icon rail (remembered). Tablets start as the rail and open over
  // the page (`float`).
  const compact = useMediaQuery(COMPACT_QUERY);
  const tablet = useMediaQuery(TABLET_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const rail = !compact && collapsed;
  const float = tablet && !collapsed;

  // AGENTES (ADR 0083 and its addendum): the agents that talk to me (who manages agents may list the rest), the ones in
  // no group, then each group of agents, each with my pinned ones on top and the rest in my order. A row opens its DM,
  // so "the rest" are the agents whose DM opens for me (`opensDm`): the ones I manage, never someone's private agent
  // the key doesn't reach (ADR 0085 addendum of 2026-11-17), which Team still lists.
  const manages = can(org, "manage_agents");
  const team = dir.agents.filter((a) => !isRightHand(a));
  // Hidden from my AGENTES (my sidebar view, every device); Ctrl+K still finds them. "Mostrar ocultos" lists them again.
  const hiddenIds = new Set(view.hiddenAgents ?? []);
  const [showHidden, setShowHidden] = useState(false);
  const hiddenCount = team.filter((a) => hiddenIds.has(a.id)).length;
  const shownAgents = team.filter(
    (a) => (canTalk(a) || (manages && view.showAllAgents && opensDm(a))) && (showHidden || !hiddenIds.has(a.id)),
  );
  // The agents Time doesn't list (they don't talk to me, or are hidden here), counted where they are all: Equipe.
  const unlisted = listsAllAgents(org) ? Math.max(0, team.length - shownAgents.length) : 0;
  const hideToast = useToast();
  const hideEntry = (a: Agent): MenuEntry[] => {
    const hidden = hiddenIds.has(a.id);
    return [
      {
        kind: "item",
        id: hidden ? "unhide" : "hide",
        label: t(hidden ? "sidebarAgents.unhide" : "sidebarAgents.hide"),
        icon: hidden ? "eye" : "eyeOff",
        run: () => {
          setView((now) => {
            const current = now.hiddenAgents ?? [];
            return {
              ...now,
              hiddenAgents: hidden
                ? current.filter((id) => id !== a.id)
                : [...current.filter((id) => id !== a.id), a.id],
            };
          });
          if (!hidden) hideToast.show(t("sidebarAgents.hiddenToast", { name: a.name }), "info");
        },
      },
    ];
  };
  const groups = useAgentGroups(orgId).data ?? [];
  const byGroup = agentSections(shownAgents, groups, (a) => a.id);
  const ordered = (items: Agent[]) => sortAgents(items, view.agentSort, me.user.id, busy, lastActive);
  // Pinned hero: up to four agents pinned on top leave the list for a row of big faces under the
  // search. The rail keeps them as rows.
  // TALOS: the right hand (the Doug, the team's chief) always first in the row, fixed; then the pinned ones.
  const pinnedLoose = splitPinned(byGroup.ungrouped, pins.agents, (a) => a.id).top;
  // The redesign (docs/adr/doug-0055-redesign-vidro.md): no row of big faces. "Fixado" leads the list: the Doug, then up
  // to four agents the person pinned, as rows. The rail keeps them as rows of its own list.
  const hero: Agent[] = [];
  const fixed = rail || personal ? [] : pinnedLoose.slice(0, HERO_MAX);
  // The list: every agent not under Fixado, in the person's order (the latest message first by default). A pin past
  // Fixado's four only marks its row: it doesn't move it.
  const loose = ordered(byGroup.ungrouped.filter((a) => !fixed.includes(a)));
  // Members never see an empty group; who arranges the agents keeps them, to drop agents in.
  const agentGroups = byGroup.groups.filter((g) => g.items.length > 0 || (manages && g.group.agentIds.length === 0));
  const groupIds = agentGroups.map((g) => `group:${g.group.id}` as SectionId);
  // A long team starts with its groups closed. Closed, a group still shows who works, waits or wrote to me.
  const groupsOpen = shownAgents.length <= 12;
  const organize = manages && !rail;
  const drag = useAgentDrag(groups);
  const moveAgent = useMoveAgent(groups);
  const [groupDialog, setGroupDialog] = useState<GroupDialogFor | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<AgentGroup | null>(null);
  const groupMenuEntries = useGroupEntries();
  const groupChoices = (group: AgentGroup) => ({
    group,
    index: groups.findIndex((g) => g.id === group.id),
    count: groups.length,
    onRename: () => setGroupDialog({ mode: "rename", group }),
    onDelete: () => setDeletingGroup(group),
  });
  const agentsUnread = shownAgents.reduce((n, a) => n + (dmOf.get(a.id)?.unread ?? 0), 0);
  const teamUnread = agentsUnread + (rail || personal ? 0 : directsUnread);
  const workingAgents = shownAgents.filter((a) => busy.has(a.id)).length;
  // "Mudar de grupo" in an agent's right click: the keyboard's way to what dragging does.
  const groupEntries = (a: Agent): MenuEntry[] => {
    const current = groupOf(groups, a.id)?.id ?? null;
    const choices = groups.length ? [{ id: null, name: t("agentGroups.none") }, ...groups] : [];
    return [
      { kind: "separator" },
      ...(choices.length ? [{ kind: "header" as const, label: t("sidebarAgents.changeGroup") }] : []),
      ...choices.map(
        (g): MenuEntry => ({
          kind: "item",
          id: `group-${g.id ?? "none"}`,
          label: g.name,
          // The menu's other items have icons: the groups' line up with them. Its own group is dimmed.
          icon: "layers",
          disabled: g.id === current,
          run: () => moveAgent(a.id, g.id),
        }),
      ),
      {
        kind: "item",
        id: "new-group",
        label: t("sidebarAgents.newGroupWith", { name: a.name }),
        icon: "plus",
        run: () => setGroupDialog({ mode: "create", agentIds: [a.id] }),
      },
    ];
  };
  // Who has no AI yet (a new workspace's whole team, before one is connected): still listed, its line says so.
  const aiStatus = useAiStatus(orgId);
  const agentRow = (a: Agent) => {
    const dm = dmOf.get(a.id);
    const unread = dm?.unread ?? 0;
    // Groups are made by who holds "Edit agents"; an agent moves in or out of one only for who manages it (ADR 0085
    // addendum of 2026-11-17): the key alone doesn't reach someone's private agent.
    const arranges = managesAgent(a);
    return (
      <ErrorBoundary
        key={a.id}
        resetKey={a}
        // Still a row the drag counts (`useAgentDrag`), so a drop below it lands where the pointer is.
        fallback={() => (
          <div className="sidebar__row" data-agent-row={a.id}>
            <UnshownRow />
          </div>
        )}
      >
        <AgentRow
          agent={a}
          unread={unread}
          waitingFor={waitingFor.get(a.id)}
          live={busy.has(a.id) || waits.has(a.id) || waitingFor.has(a.id) || unread > 0}
          pinned={pins.agents.includes(a.id)}
          onPrefetch={() => dm && prefetch(dm.channelId)}
          onOpen={() => markOpen(dm?.channelId ?? a.id)}
          drag={organize && arranges ? drag.row(a.id) : undefined}
          menuExtra={[...hideEntry(a), ...(arranges ? groupEntries(a) : [])]}
          noAi={aiStateOf(aiStatus.data, a.id) === "no_ai"}
        />
      </ErrorBoundary>
    );
  };
  // Only the middle scrolls: the workspace card on top and the foot stay put. The active item
  // paints its own background (no sliding pill).
  const navRef = useRef<HTMLDivElement>(null);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // The list fades out at an edge only while there is more to scroll past it (no hard cut); re-checked as lists load.
  useScrollEdges(navRef, [channels.data, directs.length, shownAgents.length, groups.length, rail]);
  // A section's heading never ends what shows of the list without a row under it (Time, last, in a new workspace).
  const belowFold = useKeepWithNext(navRef, [channels.data, directs.length, shownAgents.length, groups.length, rail]);

  // A tablet's open sidebar folds back on a new page, a width change, Esc (before the page sees it: Esc in a channel
  // would stop an agent; an open menu closes first), a press outside it and focus leaving it (Tab past its end would
  // land on the page under it).
  const sideRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page or width closes it
  useEffect(() => closeTabletSidebar(), [pathname, tablet]);
  useEffect(() => {
    if (!float) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(OPEN_LAYER)) return;
      e.preventDefault();
      // Focus on a row the rail hides would be lost: back to the toggle (the title bar's, in the Mac app).
      if (sideRef.current?.contains(document.activeElement)) {
        document.querySelector<HTMLElement>("[data-sidebar-toggle]")?.focus();
        toggleFocus.current = true;
      }
      closeTabletSidebar();
    };
    // Not the title bar's toggle: its click closes it after the press.
    const onOutside = (e: Event) => {
      const t = e.target;
      if (!(t instanceof Element) || sideRef.current?.contains(t) || t.closest("[data-sidebar-toggle]")) return;
      if (!document.querySelector(OPEN_LAYER)) closeTabletSidebar();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("focusin", onOutside, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("focusin", onOutside, true);
    };
  }, [float]);
  // The full sidebar has its toggle on top and the rail at its foot, so a press (or Esc) swaps the button for another
  // one: focus that was on it follows it, or it would fall to the page and the next press would need the mouse.
  const toggleFocus = useRef(false);
  const onToggle = () => {
    toggleFocus.current = document.activeElement?.matches("[data-sidebar-toggle]") ?? false;
    toggleCollapsed();
  };
  // The sidebar's toggle, in one place at every width: beside ⌘K (beside the bell in a personal workspace), under them
  // in the rail. In a phone's drawer it closes the drawer.
  const collapseLabel = compact ? t("shell.closeNav") : collapsed ? t("shell.expandNav") : t("shell.collapseNav");
  const collapseProps = {
    variant: "ghost",
    iconOnly: true,
    icon: "sidebar",
    "data-sidebar-toggle": "",
    "aria-label": collapseLabel,
    title: collapseLabel,
    "aria-expanded": compact || !collapsed,
    onClick: compact ? () => drawer?.close({ restoreFocus: true }) : onToggle,
  } as const;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the rail flips
  useLayoutEffect(() => {
    if (!toggleFocus.current) return;
    toggleFocus.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    sideRef.current?.querySelector<HTMLElement>("[data-sidebar-toggle]")?.focus();
  }, [rail]);

  // The open conversation stays in sight: once per navigation (as soon as its row exists), a row
  // hidden past the list's edge is brought to the middle. Later scrolling is the person's. A pinned agent's face
  // counts too: the pinned row leads the list and scrolls away with it.
  const shownFor = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry when the lists load
  useLayoutEffect(() => {
    const nav = navRef.current;
    const active = nav?.querySelector<HTMLElement>(':is(.sidebar__item, .sidebar__hero-link)[data-status="active"]');
    if (!nav || !active || shownFor.current === pathname) return;
    shownFor.current = pathname;
    const n = nav.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    if (a.top < n.top || a.bottom > n.bottom) nav.scrollTop += a.top - n.top - (nav.clientHeight - a.height) / 2;
  }, [pathname, channels.data, directs.length, shownAgents.length, rail]);

  // The person's order of the sections (SidebarOrder.tsx); a section with nothing to show leaves no line.
  const sectionOrder = useSectionOrder(orgId, personal, useTeamFirst(orgId, personal));
  // A team's groups go by the name the person gave them ("Clientes", "Projetos"), "Grupos" until then; their header's
  // menu renames them (GroupsNameDialog).
  const groupsName = !personal ? org.chatPrefs?.groupsName : undefined;
  const [namingGroups, setNamingGroups] = useState(false);
  const sectionMenu = (id: SectionKey) =>
    entityMenu(() => [
      { kind: "header", label: id === "channels" && groupsName ? groupsName : sectionName(t, id, personal) },
      ...(id === "channels" && !personal
        ? [
            {
              kind: "item" as const,
              id: "rename-groups",
              label: t("shell.groupsName.rename"),
              icon: "edit" as IconName,
              run: () => setNamingGroups(true),
            },
          ]
        : []),
      ...sectionOrder.entries(id),
    ]);
  // What the headers' + and the sidebar's own menu (right click on its empty space) create, each as far as the role allows.
  const item = (id: string, label: string, icon: IconName, run: () => void): MenuEntry => ({
    kind: "item",
    id,
    label,
    icon,
    run,
  });
  const newChannelItem = can(org, "create_channels")
    ? [item("new-channel", t(modeKey(org, "shell.sidebarMenu.newChannel")), "channel", () => setCreatingChannel(true))]
    : [];
  const newCategoryItem = can(org, "manage_channels")
    ? [item("new-category", t("channelCategories.newCategory"), "layers", () => setNewCategory({}))]
    : [];
  const archivedItem =
    archivedChannels.length > 0
      ? [item("archived-channels", t("channel.archivedTitle"), "archive", () => setShowArchived(true))]
      : [];
  const createAgentItem = makesAgents(org) ? [item("create-agent", t("shell.createAgent"), "plus", newAgent)] : [];
  const newGroupItem = manages
    ? [item("new-group", t("agentGroups.newGroup"), "layers", () => setGroupDialog({ mode: "create" }))]
    : [];
  const groupsClosed = groupIds.every((id) => !sections.isOpen(id, groupsOpen));
  // The channels the sidebar lists. A personal workspace (ADR 0159) leaves out #general while no one else is in it
  // (unless it is open or something new waits there). With none to list, its group conversations show only for who
  // may create one: the section then holds a "New group conversation" row, the way to the first.
  const quietGeneral = (c: Channel) =>
    c.name === "general" && !looksUnread(c) && !c.mentionCount && !pathname.endsWith(`/c/${c.id}`);
  const listedChannels = (channels.data ?? []).filter(
    (c) => !dmChannels.has(c.id) && !(personal && alone && quietGeneral(c)),
  );
  const channelsShown = !personal || listedChannels.length > 0 || newChannelItem.length > 0;
  // A tool's link keeps the browser's menu, from the mouse and the keyboard alike.
  const spaceEvent = (e: { target: EventTarget }) => !(e.target instanceof Element && e.target.closest("a[href]"));
  const sidebarMenu = entityMenu(() => [
    { kind: "header", label: t("shell.sidebarMenu.title") },
    item("customize", t("shell.customizeSidebar"), "settings", () => setCustomizing(true)),
    { kind: "separator" },
    ...newChannelItem,
    ...newCategoryItem,
    { kind: "separator" },
    ...createAgentItem,
    ...newGroupItem,
    item("team", t("shell.team"), "agent", () => void navigate({ to: "/org/$orgId/team", params: { orgId } })),
    { kind: "separator" },
    sectionOrder.restore,
  ]);
  // The agents' rows, under the Agentes header in a team's workspace and with none in a personal one (ADR 0159).
  const agentRows = (
    <>
      {/* TALOS: the right hand heads the faces on top, so the list doesn't name it twice. */}
      {rightHand && (rail || personal) && (
        <RightHandRow
          rail={rail}
          agent={rightHand}
          unread={rightHandDm?.unread ?? 0}
          onPrefetch={() => rightHandDm && prefetch(rightHandDm.channelId)}
          onOpen={() => rightHandDm && markOpen(rightHandDm.channelId)}
        />
      )}
      {dir.loading && team.length === 0 && <SidebarSkeleton count={2} avatar label={t("common.loadingList")} />}
      {loose.map(agentRow)}
    </>
  );
  // Uso at the sidebar's foot: Configurações › Uso, which every member opens (settings-sections.ts).
  const usageName = t(settingsSectionNameKey(org, "usage"));
  const usageButton = (
    <Button
      variant="ghost"
      iconOnly
      icon="chart"
      className="sidebar__footbar-btn"
      aria-label={usageName}
      title={usageName}
      onClick={() => void navigate({ to: "/org/$orgId/settings/$section", params: { orgId, section: "usage" } })}
    />
  );
  // The rail's head (the owner, 24 November 2026, after Grok's): Início, then the toggle that opens the sidebar again.
  // The tools and places are the open sidebar's; the rail keeps the faces.
  const dock = (
    <div className="sidebar__group sidebar__tools sidebar__dock sidebar__rail-head">
      <Link to="/org/$orgId/team" params={{ orgId }} className="sidebar__item" title={railTip("home")}>
        <Icon name="home" />
        <span className="sidebar__item-label">{t("shell.home")}</span>
      </Link>
      <Button {...collapseProps} className="sidebar__collapse" />
    </div>
  );
  // The people I talk to, under Time after the agents in a team's sidebar (the rail keeps their own section).
  const personRows = directs.map(({ dm, member }) => (
    <ErrorBoundary key={dm.channelId} resetKey={member} fallback={unshownRow}>
      <PersonRow
        member={member}
        unread={dm.unread}
        pinned={pins.people.includes(member.userId)}
        onPrefetch={() => prefetch(dm.channelId)}
        onOpen={() => markOpen(dm.channelId)}
      />
    </ErrorBoundary>
  ));
  // Fixado (docs/adr/doug-0055-redesign-vidro.md): the Doug, then the agents the person pinned, on top of the list.
  const fixedBlock = !rail && !personal && (rightHand || fixed.length > 0) && (
    <section
      className="sidebar__group sidebar__section sidebar__section--part sidebar__fixed"
      data-open="true"
      // No "Fixado" title (the owner, 24 November 2026): the Doug leads the list on its own, the one to talk to first.
      aria-label={t("places.fixed")}
    >
      {rightHand && (
        <RightHandRow
          rail={rail}
          agent={rightHand}
          unread={rightHandDm?.unread ?? 0}
          onPrefetch={() => rightHandDm && prefetch(rightHandDm.channelId)}
          onOpen={() => rightHandDm && markOpen(rightHandDm.channelId)}
        />
      )}
      {fixed.map(agentRow)}
    </section>
  );
  const blocks: Record<SectionKey, ReactNode> = {
    // A personal workspace's list is its conversations (ADR 0159): a tool comes into sight only while something
    // waits in it, or once the person put it there; Início, Go to… and the other tools are in More at the end.
    tools: personal
      ? listed.length > 0 && (
          <div className="sidebar__group sidebar__tools">
            <ToolList items={listed} row={toolRow} />
          </div>
        )
      : null,
    channels: channelsShown && (
      <SidebarChannels
        channels={listedChannels}
        loading={channels.isLoading}
        sections={sections}
        onNewChannel={(categoryId) => setCreatingChannel(categoryId ?? true)}
        onNewCategory={(withChannel) => setNewCategory(withChannel ? { withChannel } : {})}
        onPrefetch={prefetch}
        headProps={sectionMenu("channels")}
        addEntries={[...newChannelItem, ...newCategoryItem, ...archivedItem]}
        pinned={pins.channels}
        faces={!personal ? { rightHandId: rightHand?.id ?? null } : undefined}
      />
    ),
    agents: (dir.loading ||
      rightHand ||
      (team.length > 0 ? shownAgents.length > 0 || manages : createAgentItem.length > 0)) && (
      <>
        {personal ? (
          // No header in a personal workspace (ADR 0159): its agents are the list, its right hand first.
          <div className="sidebar__group sidebar__agents-plain">{agentRows}</div>
        ) : (
          <SidebarSection
            id="agents"
            label={rail ? t("shell.agents") : t("places.team")}
            sections={sections}
            className="sidebar__section--part"
            headProps={sectionMenu("agents")}
            // Who works, workspace-wide, at a glance (ADR 0084 addendum); closed, the part hides its groups too: their
            // unread count with its own.
            status={
              workingAgents > 0 && (
                <span className="sidebar__section-working">{t("sidebarAgents.working", { count: workingAgents })}</span>
              )
            }
            // Time holds the people too (outside the rail): closed, it keeps their unread with the agents'.
            summary={teamUnread > 0 && <UnreadCount count={teamUnread} />}
            action={
              <>
                <Menu
                  align="end"
                  label={t("sidebarAgents.options")}
                  trigger={
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      icon="more"
                      className="sidebar__section-add"
                      aria-label={t("sidebarAgents.options")}
                      title={t("sidebarAgents.options")}
                    />
                  }
                >
                  <MenuRadioGroup
                    label={t("sidebarAgents.order")}
                    value={view.agentSort}
                    onValueChange={(v) => setView((now) => ({ ...now, agentSort: v as AgentSort }))}
                    options={AGENT_SORTS.map((value) => ({ value, label: t(`sidebarAgents.sort.${value}`) }))}
                  />
                  {manages && (
                    <>
                      <MenuSeparator />
                      <MenuCheckboxItem
                        checked={view.showAllAgents}
                        onCheckedChange={(on) => setView((now) => ({ ...now, showAllAgents: on }))}
                      >
                        {t("sidebarAgents.showAll")}
                      </MenuCheckboxItem>
                    </>
                  )}
                  {hiddenCount > 0 && (
                    <>
                      <MenuSeparator />
                      <MenuCheckboxItem checked={showHidden} onCheckedChange={setShowHidden}>
                        {t("sidebarAgents.showHidden", { count: hiddenCount })}
                      </MenuCheckboxItem>
                    </>
                  )}
                  {(agentGroups.length > 0 || manages) && <MenuSeparator />}
                  {agentGroups.length > 0 && (
                    <MenuItem
                      icon={groupsClosed ? "chevronDown" : "chevronUp"}
                      onSelect={() => sections.setAll(groupIds, groupsClosed)}
                    >
                      {groupsClosed ? t("sidebarAgents.expandAll") : t("sidebarAgents.collapseAll")}
                    </MenuItem>
                  )}
                  {manages && (
                    <MenuItem
                      icon="layers"
                      onSelect={() =>
                        void navigate({ to: "/org/$orgId/team", params: { orgId }, search: { view: "sectors" } })
                      }
                    >
                      {t("sidebarAgents.organize")}
                    </MenuItem>
                  )}
                  {/* The agents Time doesn't list, in a team's full sidebar: here instead of a row under them. */}
                  {!personal && !rail && unlisted > 0 && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        icon="agent"
                        onSelect={() => void navigate({ to: "/org/$orgId/team", params: { orgId } })}
                      >
                        {t("sidebarAgents.more", { count: unlisted })}
                      </MenuItem>
                    </>
                  )}
                </Menu>
                <SectionAdd label={t("sidebarAgents.add")} entries={[...createAgentItem, ...newGroupItem]} />
              </>
            }
            drop={organize ? drag.zone(null) : undefined}
          >
            {agentRows}
            {!rail && personRows}
            {/* Time is never a bare heading: with no row of its own (no agent yet, or all in groups or hidden), the way to
                the rest or to a first agent. */}
            {!rail &&
              !personal &&
              !dir.loading &&
              loose.length === 0 &&
              personRows.length === 0 &&
              (unlisted > 0 ? (
                <Link to="/org/$orgId/team" params={{ orgId }} className="sidebar__item sidebar__see-all">
                  <Icon name="agent" />
                  <span className="sidebar__item-label">{t("sidebarAgents.more", { count: unlisted })}</span>
                </Link>
              ) : (
                createAgentItem.length > 0 && <NewAgentRow onOpen={newAgent} />
              ))}
          </SidebarSection>
        )}
        {agentGroups.map(({ group, items }) => {
          const list = ordered(items);
          // Where a dragged row would land: a line before the row at that place among the others.
          const others = list.filter((a) => a.id !== drag.dragging);
          const lineAt = drag.over?.groupId === group.id ? drag.over.index : null;
          const line = <span className="sidebar__drop-line" aria-hidden="true" />;
          const workingHere = list.filter((a) => busy.has(a.id)).length;
          return (
            <SidebarSection
              key={group.id}
              id={`group:${group.id}`}
              label={group.name}
              mark={<RoleMark color={group.color ?? "graphite"} icon={group.icon ?? "person"} size={16} />}
              sections={sections}
              defaultOpen={groupsOpen}
              className="sidebar__section--category sidebar__section--group"
              headProps={
                manages
                  ? entityMenu(() => [{ kind: "header", label: group.name }, ...groupMenuEntries(groupChoices(group))])
                  : undefined
              }
              summary={
                workingHere > 0 && (
                  <span className="sidebar__section-working">{t("sidebarAgents.working", { count: workingHere })}</span>
                )
              }
              action={
                <>
                  {manages && <GroupMenu {...groupChoices(group)} className="sidebar__section-add" />}
                  <span className="sidebar__section-count" title={t("sidebarAgents.count", { count: list.length })}>
                    {list.length}
                  </span>
                </>
              }
              drop={organize ? drag.zone(group.id) : undefined}
            >
              {list.map((a) => (
                <Fragment key={a.id}>
                  {lineAt === others.indexOf(a) && line}
                  {agentRow(a)}
                </Fragment>
              ))}
              {lineAt !== null && lineAt >= others.length && line}
              {manages && group.agentIds.length === 0 && (
                <span className="sidebar__drop-hint">{t("agentGroups.dropHere")}</span>
              )}
            </SidebarSection>
          );
        })}
        {/* A team's full sidebar is the mock's Time: its agents and people only (docs/adr/doug-0055-redesign-vidro.md).
            The agents not listed are its head's "···" (and Ferramentas › Time), a new agent its head's "+". */}
        {(personal || rail) && unlisted > 0 && (
          <Link to="/org/$orgId/team" params={{ orgId }} className="sidebar__item sidebar__see-all">
            <Icon name="agent" />
            <span className="sidebar__item-label">{t("sidebarAgents.more", { count: unlisted })}</span>
          </Link>
        )}
        {/* New agent right under the agents in a personal workspace (ADR 0159); the rail's tile, with no headers there
            (a team's rail has its own in the foot). */}
        {createAgentItem.length > 0 &&
          personal &&
          (rail ? <CreateAgentTile onOpen={newAgent} /> : <NewAgentRow onOpen={newAgent} />)}
      </>
    ),
    // A personal workspace lists people only once someone else is a member (a family, ADR 0159).
    // The rail has no header or empty line to show: no one to list leaves no section (nor its rule) there.
    // A team's people are under Time with its agents (docs/adr/doug-0055-redesign-vidro.md); the rail keeps them apart.
    people: !(personal && alone) && !(rail && directs.length === 0) && (personal || rail) && (
      <SidebarSection
        id="people"
        label={t("shell.directMessages")}
        sections={sections}
        className="sidebar__section--part"
        headProps={sectionMenu("people")}
        summary={directsUnread > 0 && <UnreadCount count={directsUnread} />}
        // "Nova mensagem" is Ir para…, which finds anyone (people and agents).
        action={
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="plus"
            className="sidebar__section-add"
            aria-label={t("shell.sidebarMenu.newMessage")}
            title={t("shell.sidebarMenu.newMessage")}
            onClick={openPalette}
          />
        }
      >
        {directs.map(({ dm, member }) => (
          <ErrorBoundary key={dm.channelId} resetKey={member} fallback={unshownRow}>
            <PersonRow
              member={member}
              unread={dm.unread}
              pinned={pins.people.includes(member.userId)}
              onPrefetch={() => prefetch(dm.channelId)}
              onOpen={() => markOpen(dm.channelId)}
            />
          </ErrorBoundary>
        ))}
        {!rail && directs.length === 0 && !dms.isLoading && (
          <p className="sidebar__empty">
            {t("sidebarAgents.dmsEmpty")}{" "}
            <button type="button" className="ac-link" onClick={openPalette}>
              {t("shell.sidebarMenu.newMessage")}
            </button>
          </p>
        )}
      </SidebarSection>
    ),
  };

  // The inbox: at the end of my row in the foot, or beside me on top in a personal workspace.
  const bell = (
    <Link
      to="/org/$orgId/notifications"
      params={{ orgId }}
      className="sidebar__bell"
      title={t("shell.notifications")}
      aria-label={
        unreadNotifications > 0
          ? t("shell.unreadNotifications", { count: unreadNotifications })
          : t("shell.notifications")
      }
    >
      <Icon name="bell" />
      {unreadNotifications > 0 && (
        <CountBadge key={bumps} className={cx("sidebar__unread", bumps > 0 && "sidebar__bump")}>
          {badgeCount(unreadNotifications)}
        </CountBadge>
      )}
    </Link>
  );
  // The product's name on top: the client's, on a server deployed for one (ADR doug-0032).
  const brand = useSyncExternalStore(subscribeBrand, brandName, brandName);
  // TALOS's head opens the workspace's own menu from the person's.
  const headRef = useRef<HTMLDivElement>(null);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const accountActions = useRef<AccountActions | null>(null);
  // The workspace header's line. Each count with its own plural: one summary string followed the people's, so
  // "1 agentes".
  const headCounts = overview.data
    ? [
        t("settings.tileState.members", { count: overview.data.people }),
        t("sidebarAgents.count", { count: overview.data.agents }),
      ]
    : [];
  const summary = headCounts.length > 0 ? headCounts.join(" · ") : null;

  const heroRow =
    hero.length > 0 ? (
      <PinnedHero
        agents={hero}
        unreadOf={(id) => dmOf.get(id)?.unread ?? 0}
        onPrefetch={(id) => {
          const dm = dmOf.get(id);
          if (dm) prefetch(dm.channelId);
        }}
        onOpen={(id) => markOpen(dmOf.get(id)?.channelId ?? id)}
        drag={organize ? (id) => (id === rightHand?.id ? undefined : drag.row(id)) : undefined}
        menuExtra={(a) => (isRightHand(a) ? [] : [...hideEntry(a), ...(manages ? groupEntries(a) : [])])}
      />
    ) : null;

  return (
    <nav
      className="sidebar"
      aria-label={t("shell.nav")}
      data-rail={rail}
      data-float={float || undefined}
      ref={sideRef}
      // Its faces' sizes follow the mode (the agents' and New agent's, ADR 0164).
      data-personal={personal || undefined}
      {...drawer?.navProps}
    >
      <div className="sidebar__top">
        <WorkspaceSky part="side" rail={rail} />
        {rail && !personal && dock}
        {/* The signature on top (IDENTIDADE.md §3): the Doug close up and the name, no box. */}
        {!rail &&
          (personal ? (
            <Logo className="sidebar__assina" size={18} mark={<SidebarMark />} />
          ) : (
            // The redesign (docs/adr/doug-0055-redesign-vidro.md): the official logo, the product's name over the
            // workspace's, and the collapse; Agora and the bell sit at the foot with the person.
            <div className="sidebar__brand">
              <WorkspaceSwitcher brand={brand} />
              <Button {...collapseProps} size="sm" className="sidebar__collapse" />
            </div>
          ))}
        {personal ? (
          // A personal workspace (ADR 0159): the person on top (their account, settings and workspaces in one menu),
          // Agora, the bell and the collapse beside them. The desktop app's title bar has its own Agora and collapse
          // (desktop.css).
          <div className="sidebar__org sidebar__org--person">
            <AccountMenu personal />
            <AgoraButton below={compact} className="sidebar__agora" />
            {bell}
            <Button {...collapseProps} size="sm" className="sidebar__head-collapse" />
          </div>
        ) : (
          <>
            {/* TALOS: the person on top (their face, name, the workspace under it, the bell beside), one menu for the
                workspaces and the account; no card at the foot repeating it. The rail has nothing on top: its list
                starts there and the person, the bell, Go to… and the toggle are one card at its foot. */}
            {/* Search or ask (⌘K), then the five places (docs/adr/doug-0055-redesign-vidro.md). Every tool that had a
                row here is a tile of Ferramentas. */}
            {!rail && (
              <button type="button" className="sidebar__search" onClick={openPalette} title={t("palette.jump")}>
                <Icon name="search" size={16} />
                <span className="sidebar__search-label">{t("places.search")}</span>{" "}
                <span className="sidebar__search-keys" aria-hidden="true">
                  {modKey()} K
                </span>
              </button>
            )}
            {!rail && <PlacesNav waiting={waitingTotal} />}
          </>
        )}
      </div>

      {/* Space, not lines, between the tools, the channels, the agents and the people. A right click on the space
          between the rows (not on a row or a header, which have their own) opens the sidebar's menu; a link with no
          menu of its own (a tool) keeps the browser's. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the right click and Shift+F10 of the sidebar's own menu */}
      <div
        className="sidebar__scroll"
        ref={navRef}
        onKeyDown={(e) => spaceEvent(e) && sidebarMenu.onKeyDown(e)}
        onContextMenu={(e) => spaceEvent(e) && sidebarMenu.onContextMenu(e)}
      >
        {/* TALOS: the pinned faces lead the list and scroll away with it (like a chat app's pinned chats), so the
            list below gets the room. */}
        {heroRow}
        {fixedBlock}
        {/* The rail leads with the faces (the owner, 24 November 2026): the agents, the Doug first, then the groups. */}
        {(rail
          ? [...sectionOrder.order].sort((a, b) => Number(b === "agents") - Number(a === "agents"))
          : sectionOrder.order
        )
          .filter((id) => blocks[id])
          .map((id) => sectionOrder.block(id, blocks[id], !rail))}
      </div>
      {/* A section kept below the fold with its rows (`useKeepWithNext`): a cue at the list's foot that goes to it. */}
      {belowFold && !rail && (
        <button type="button" className="sidebar__below" onClick={belowFold.reveal}>
          {belowFold.label}
          <Icon name="arrowDown" size={14} />
        </button>
      )}

      {/* A personal workspace's end (ADR 0159): one More, holding Início, Go to… and every tool not in sight. */}
      {personal && (
        <div className="sidebar__end">
          <MoreTools
            items={inMore}
            row={toolRow}
            countOf={countOf}
            hiddenCount={moreBadge}
            onCustomize={() => setCustomizing(true)}
            home
          />
        </div>
      )}

      <ArchivedChannelsDialog open={showArchived} onClose={() => setShowArchived(false)} />
      <GroupsNameDialog open={namingGroups} onClose={() => setNamingGroups(false)} />
      <NewChannelDialog
        open={creatingChannel !== false}
        onOpenChange={(open) => setCreatingChannel(open)}
        category={typeof creatingChannel === "string" ? creatingChannel : null}
      />
      <NewCategoryDialog
        open={newCategory !== null}
        onOpenChange={(open) => !open && setNewCategory(null)}
        withChannel={newCategory?.withChannel}
      />
      <SidebarSetupDialog open={customizing} onClose={() => setCustomizing(false)} />
      {groupDialog && <GroupNameDialog purpose={groupDialog} onClose={() => setGroupDialog(null)} />}
      {deletingGroup && <DeleteGroupDialog group={deletingGroup} onClose={() => setDeletingGroup(null)} />}

      {/* TALOS: no feedback row at the bottom (it went to TALOS's team); the list keeps the room. */}
      {/* No foot in a personal workspace (ADR 0159): the person, the bell and the collapse are on top. */}
      {!personal && (
        <div className="sidebar__foot">
          {/* How many agents work now, as a quiet line over the account card (no sky rising from the foot). */}
          {/* The person at the foot (docs/adr/doug-0055-redesign-vidro.md): their face and name open their menu (and
              from it the workspaces'), then the gear for the settings. Agora and the bell (with something unread) show
              while the foot is hovered or focused (vidro.css), so the foot reads as the mock's; the unread count also
              stays on Ferramentas' Notificações tile. */}
          {!rail && (
            <div className="sidebar__person" ref={headRef}>
              {/* The head's own button: one click opens the workspace's full-screen menu, "Você" first in it. */}
              <AccountMenu head onWorkspace={() => setWorkspaceOpen(true)} actions={accountActions} />
              <WorkspaceMenu
                summary={summary}
                control={{ open: workspaceOpen, onOpenChange: setWorkspaceOpen, anchor: headRef }}
                you={accountActions}
              />
              <span className="sidebar__me-acts">
                <AgoraButton below={compact} className="sidebar__agora" />
                {unreadNotifications > 0 && bell}
                <Link
                  to="/org/$orgId/settings"
                  params={{ orgId }}
                  className="sidebar__gear"
                  title={t("shell.settings")}
                  aria-label={t("shell.settings")}
                >
                  {/* 16, as every icon of the foot's one row (vidro.css). */}
                  <Icon name="cog" size={16} />
                </Link>
              </span>
            </div>
          )}
          {/* The foot's tools, as in a code editor's: Uso, and the owner's update when a newer TALOS is published
              (docs/adr/doug-0063-update-from-the-app.md). The rail keeps them in its card below. */}
          {!rail && (
            <div className="sidebar__footbar">
              {usageButton}
              <ServerUpdateButton className="sidebar__footbar-btn sidebar__footbar-update" />
            </div>
          )}
          {/* The full sidebar creates from the Agentes header's + (always shown on touch screens); the rail has no
              headers. */}
          {rail && createAgentItem.length > 0 && <CreateAgentTile onOpen={newAgent} />}
          {/* The rail's one card at its foot, read from the bottom up: me (my account's menu, which also opens the
              workspace's full-screen one: the rail has no workspace mark on top), the bell, Go to… and the toggle. */}
          {rail && (
            <div className="sidebar__me sidebar__me--rail" ref={headRef}>
              <ServerUpdateButton className="sidebar__footbar-btn sidebar__footbar-update" />
              <AgoraButton below={compact} className="sidebar__agora" />
              {bell}
              {/* The face holds the rest (the owner, 24 November 2026): Go to…, Uso and the settings are in its menu. */}
              <AccountMenu
                onWorkspace={() => setWorkspaceOpen(true)}
                actions={accountActions}
                rail={{ jump: openPalette, usage: usageName }}
              />
              <WorkspaceMenu
                summary={summary}
                control={{ open: workspaceOpen, onOpenChange: setWorkspaceOpen, anchor: headRef }}
                you={accountActions}
              />
            </div>
          )}
        </div>
      )}
    </nav>
  );
}

/** Create agent as one of the rail's tiles (the full sidebar creates from the Agents header's +). */
/**
 * New agent under the agents (ADR 0159, ADR 0164): a row like theirs, an empty face with a plus where a face would be,
 * so it reads as the next one.
 */
function NewAgentRow({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="sidebar__item sidebar__new-agent" onClick={onOpen}>
      <span className="sidebar__new-agent-face" aria-hidden="true">
        <Icon name="plus" size={16} />
      </span>
      <span className="sidebar__item-label">{t("sidebarAgents.newAgent")}</span>
    </button>
  );
}

function CreateAgentTile({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <Button block variant="ghost" className="sidebar__create" title={t("shell.createAgent")} onClick={onOpen}>
      <Icon name="plus" />
      <span className="sidebar__item-label">{t("shell.createAgent")}</span>
    </Button>
  );
}

/**
 * A sidebar category that opens and closes. Closed, it keeps its open page's row in sight (CSS shows
 * only the active item), and shows `summary` (a count) on its header.
 * On the icon rail the header goes away and every item shows. `drop`: it takes dragged channels or agents.
 */
function SidebarSection({
  id,
  label,
  sections,
  defaultOpen = true,
  summary,
  status,
  action,
  drop,
  className,
  headProps,
  mark,
  pending = false,
  children,
}: {
  id: SectionId;
  label: string;
  /**
   * What it is still loads (whether the groups are a workspace's clients' rooms): a quiet bar the label's size in its
   * place, named "loading" for screen readers, so the word never flips from one to another.
   */
  pending?: boolean;
  /** Before the label: a setor's color and icon. */
  mark?: ReactNode;
  sections: ReturnType<typeof useSidebarSections>;
  /** Open until the person closes it (a long team's groups start closed). */
  defaultOpen?: boolean;
  summary?: ReactNode;
  /** Open or closed, at the head's end: how many of its agents work ("1 trabalhando"). */
  status?: ReactNode;
  action?: ReactNode;
  /** It takes a drop: dragged agents (`useAgentDrag`), or channels taken out of their category. */
  drop?: HTMLAttributes<HTMLDivElement> & { "data-drop"?: string | boolean };
  className?: string;
  /** A channel category's header: its right click and dragging. */
  headProps?: HTMLAttributes<HTMLDivElement>;
  children: ReactNode;
}) {
  const open = sections.isOpen(id, defaultOpen);
  const bodyId = `sidebar-section-${id.replace(":", "-")}`;
  return (
    <div className={cx("sidebar__group sidebar__section", className)} data-open={open} {...drop}>
      <div className="sidebar__section-head" {...headProps}>
        <button
          type="button"
          className="sidebar__section-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => sections.toggle(id, defaultOpen)}
        >
          <Icon name="chevronDown" size={14} className="sidebar__section-chevron" />
          {mark}
          {pending ? (
            <span className="sidebar__label sidebar__label--wait">{label}</span>
          ) : (
            <span className="sidebar__label">{label}</span>
          )}
        </button>
        {status}
        {!open && summary}
        {action}
      </div>
      <div id={bodyId} className="sidebar__section-body">
        {children}
      </div>
    </div>
  );
}

/** A part header's +: a menu of what it creates (none of it allowed: no +). */
function SectionAdd({ label, entries }: { label: string; entries: MenuEntry[] }) {
  if (!entries.length) return null;
  return (
    <Menu
      align="end"
      label={label}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="plus"
          className="sidebar__section-add"
          aria-label={label}
          title={label}
        />
      }
    >
      <MenuEntries entries={entries} />
    </Menu>
  );
}

/** A button over a row's end on hover or focus (`.sidebar__row-acts`), in place of its count or role. */
function RowAction({ icon, label, onClick }: { icon: IconName; label: string; onClick: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      icon={icon}
      className="sidebar__row-menu"
      aria-label={label}
      title={label}
      onClick={onClick}
    />
  );
}

/** Where a dragged channel or category would land: the row or header it is over, and how. */
type DropMark = { key: string; where: "before" | "after" | "into" } | null;
type Dragging = { kind: "channel" | "category"; id: string };
/** One thing a category's ⋯ (and its right click) can do. */
interface CategoryAction {
  id: string;
  label: string;
  icon: IconName;
  run: () => void;
  danger?: boolean;
  description?: string;
}
const CATEGORY_KEY = "category:";

/**
 * The channels (ADR 0080): the "Canais" part, its channels with no category first, then one section per category
 * (closed, "Canais" hides them too, but the open channel's); closed, a category keeps the open channel and the unread
 * ones in sight (CSS). Who may manage channels arranges the categories; they and a channel's creator move it by
 * dragging, from its right click ("Mover para…") or in its details.
 */
function SidebarChannels({
  channels: all,
  loading,
  sections,
  onNewChannel,
  onNewCategory,
  onPrefetch,
  headProps,
  addEntries,
  pinned,
  faces,
}: {
  channels: Channel[];
  loading: boolean;
  sections: ReturnType<typeof useSidebarSections>;
  /** A category's + (its id), or a new channel with none (null). */
  onNewChannel: (categoryId: string | null) => void;
  /** A new category, with the channel whose menu asked for it. */
  onNewCategory: (withChannel?: string) => void;
  onPrefetch: (channelId: string) => void;
  /** "Canais"' header: the section's own menu (its place in the sidebar). */
  headProps?: HTMLAttributes<HTMLDivElement>;
  /** What "Canais"' + creates. */
  addEntries: MenuEntry[];
  /** The channels pinned on top of "Canais" ("Fixar no topo"), in order. */
  pinned: readonly string[];
  /**
   * A team's full sidebar (docs/adr/doug-0055-redesign-vidro.md): each client's row as the mock draws it, two faces (who
   * spoke last, with the Doug beside) and the last line under the name.
   */
  faces?: { rightHandId: string | null };
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const toast = useToast();
  const navigate = useNavigate();
  const categories = useChannelCategories(orgId);
  const place = usePlaceChannel(orgId);
  const placeCategory = usePlaceChannelCategory(orgId);
  const removeCategory = useDeleteChannelCategory(orgId);
  const recreate = useCreateChannelCategory(orgId);
  const manages = can(org, "manage_channels");
  // An administrator reads every channel (ADR 0151): the ones they aren't in wait under one row, not in the list.
  const path = useRouterState({ select: (s) => s.location.pathname });
  const channels = all.filter((c) => !c.seenAsAdmin || path.endsWith(`/c/${c.id}`));
  const others = all.filter((c) => !channels.includes(c));
  const mayCreate = can(org, "create_channels");
  const mayChange = (c: Channel) => managesChannel(c, me.user.id, org);
  const [renaming, setRenaming] = useState<ChannelCategory | null>(null);
  const [moving, setMoving] = useState<Channel | null>(null);
  const drag = useRef<Dragging | null>(null);
  const [mark, setMark] = useState<DropMark>(null);
  const failed = (e: unknown) => toast.show(errorText(t, e), "error");
  // "Rosa: Prontas. Qual delas…": who spoke last, by their shown name ("Você" for me, as the mock), and what they said.
  const lastLine = (m: NonNullable<Channel["lastMessage"]>) => {
    const body = previewBody(t, m.preview, m.meta ?? null, m.mediaKind);
    const mine = m.authorType === "person" && m.authorId === me.user.id;
    const who = mine ? t("shell.you") : m.authorName ? shownName(m.authorName) : null;
    return who ? `${who}: ${body}` : body;
  };

  const list = categories.data ?? [];
  const known = new Set(list.map((c) => c.id));
  // A channel whose category isn't loaded yet (or is gone) shows with the ones with none. So nothing drags until
  // the categories load: a drop would take the channel out of its category.
  const categoryOf = (c: Channel) => (c.categoryId && known.has(c.categoryId) ? c.categoryId : null);
  const pinnedChannels = pinned.flatMap((id) => channels.filter((c) => c.id === id && c.isMember));
  const unpinned = channels.filter((c) => !pinnedChannels.includes(c));
  const loose = unpinned.filter((c) => categoryOf(c) === null);
  // "Clientes" holds the clients' rooms only (docs/adr/doug-0055-redesign-vidro.md): a group matched to one of this
  // workspace's portal clients (`clientRoomOf`). With none the section is the team's "Grupos" (#general, its HQs); with
  // both, the other groups follow the clients' under a "Grupos" line. While the clients load, nothing moves.
  const portalOn = usePortalOn();
  const team = !isPersonal(org);
  const overview = usePortalOverview(orgId, team && portalOn);
  const clients = overview.data?.clients;
  // A read that failed is known too: the groups show as "Grupos" until a later read (every minute, unless the portal
  // is off) brings the clients; the bar never stays.
  const clientsKnown = !team || !portalOn || clients !== undefined || overview.isError;
  const isClientRoom = (c: Channel) => Boolean(clients && clientRoomOf(c, clients));
  const hasClients = groupsAreClients(channels, { team, portalOn, clients, failed: overview.isError });
  const looseClients = clientsKnown && hasClients ? loose.filter(isClientRoom) : loose;
  const looseGroups = clientsKnown && hasClients ? loose.filter((c) => !isClientRoom(c)) : [];
  const inCategory = (id: string) => unpinned.filter((c) => categoryOf(c) === id);
  // A category shows while it holds a channel I can see; who manages channels keeps the empty ones to drop channels in.
  const shown = manages ? list : list.filter((c) => inCategory(c.id).length > 0);
  const categoryIds = shown.map((c) => `${CATEGORY_KEY}${c.id}` as SectionId);

  // ── Dragging: a channel onto a channel (before/after) or a header (into); a header onto a header ──
  const endDrag = () => {
    drag.current = null;
    setMark(null);
  };
  const startDrag = (e: DragEvent, what: Dragging) => {
    drag.current = what;
    e.dataTransfer.effectAllowed = "move";
    // Firefox starts a drag only with some data set. Not text, or a text field it's dropped on types the id.
    e.dataTransfer.setData(`application/x-agentes-${what.kind}`, what.id);
  };
  const half = (e: DragEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2 ? "after" : "before";
  };
  const over = (e: DragEvent, key: string, where: "before" | "after" | "into") => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    if (mark?.key !== key || mark.where !== where) setMark({ key, where });
  };
  const overChannel = (e: DragEvent, c: Channel) => {
    const d = drag.current;
    if (d?.kind !== "channel") return;
    if (d.id !== c.id) return over(e, `channel:${c.id}`, half(e));
    // Over its own row it lands nowhere: not at the end of the section around it.
    e.stopPropagation();
    if (mark) setMark(null);
  };
  // "Into" the part the channel is already in lands nowhere: the server would move it to that part's end.
  const intoPart = (e: DragEvent, key: string) => {
    const d = drag.current;
    if (d?.kind !== "channel") return;
    const dragged = channels.find((c) => c.id === d.id);
    const home = dragged && categoryOf(dragged);
    if (home === undefined || key !== (home === null ? "loose" : `${CATEGORY_KEY}${home}`)) return over(e, key, "into");
    e.stopPropagation();
    if (mark) setMark(null);
  };
  const overCategory = (e: DragEvent, category: ChannelCategory) => {
    const d = drag.current;
    if (d?.kind === "channel") intoPart(e, `${CATEGORY_KEY}${category.id}`);
    else if (d?.kind === "category" && d.id !== category.id) over(e, `${CATEGORY_KEY}${category.id}`, half(e));
  };
  const overLoose = (e: DragEvent) => intoPart(e, "loose");
  // Anywhere in a category but on a row (its empty end, a row's hover buttons): a channel goes in, at its end.
  const overCategoryBody = (e: DragEvent, category: ChannelCategory) => intoPart(e, `${CATEGORY_KEY}${category.id}`);
  const drop = (e: DragEvent) => {
    const d = drag.current;
    const m = mark;
    endDrag();
    if (!d || !m) return;
    e.preventDefault();
    e.stopPropagation();
    if (d.kind === "category") {
      const target = m.key.slice(CATEGORY_KEY.length);
      const i = list.findIndex((c) => c.id === target);
      const before = m.where === "before" ? target : (list[i + 1]?.id ?? null);
      if (before !== d.id) placeCategory.mutate({ categoryId: d.id, beforeCategoryId: before }, { onError: failed });
      return;
    }
    if (m.key === "loose") return place.mutate({ channelId: d.id, categoryId: null }, { onError: failed });
    if (m.key.startsWith(CATEGORY_KEY)) {
      const categoryId = m.key.slice(CATEGORY_KEY.length);
      if (!sections.isOpen(`${CATEGORY_KEY}${categoryId}` as SectionId))
        sections.toggle(`${CATEGORY_KEY}${categoryId}` as SectionId);
      return place.mutate({ channelId: d.id, categoryId }, { onError: failed });
    }
    const target = channels.find((c) => `channel:${c.id}` === m.key);
    if (!target) return;
    const categoryId = categoryOf(target);
    const siblings = categoryId ? inCategory(categoryId) : loose;
    const i = siblings.findIndex((c) => c.id === target.id);
    const before = m.where === "before" ? target.id : (siblings[i + 1]?.id ?? null);
    const from = siblings.findIndex((c) => c.id === d.id);
    // Already there. The server would still renumber the group, and a group arranged by hand takes new
    // channels at its end instead of by name (endOfCategory).
    if (before === d.id || (from >= 0 && (siblings[from + 1]?.id ?? null) === before)) return;
    place.mutate({ channelId: d.id, categoryId, beforeChannelId: before }, { onError: failed });
  };
  const dropMark = (key: string) => (mark?.key === key ? mark.where : undefined);

  // ── Menus: a channel's and a category's right click (lib/entity-menu.ts), and a category's ⋯ ──
  const channelEntries = useChannelMenu();
  const channelMenu = (c: Channel) =>
    entityMenu(() =>
      channelEntries(c, [
        ...(mayChange(c) && list.length > 0
          ? ([
              {
                kind: "item",
                id: "move",
                label: t("channelCategories.move"),
                icon: "move",
                run: () => setMoving(c),
              },
            ] satisfies MenuEntry[])
          : []),
        ...(manages
          ? ([
              {
                kind: "item",
                id: "new-category",
                label: t("channelCategories.newWithChannel"),
                icon: "layers",
                run: () => onNewCategory(c.id),
              },
            ] satisfies MenuEntry[])
          : []),
      ]),
    );
  const deleteCategory = (category: ChannelCategory) => {
    const taken = inCategory(category.id).map((c) => c.id);
    const next = list[list.findIndex((c) => c.id === category.id) + 1]?.id ?? null;
    removeCategory.mutate(category.id, {
      onError: failed,
      onSuccess: () =>
        toast.show(
          taken.length
            ? t("channelCategories.deleted", { name: category.name, count: taken.length })
            : t("channelCategories.deletedEmpty", { name: category.name }),
          "info",
          {
            label: t("channelCategories.undo"),
            // Undo: the same name and channels, back in its place.
            run: () =>
              recreate.mutate(
                { name: category.name, channelIds: taken },
                {
                  onError: failed,
                  onSuccess: (again) => {
                    if (next) placeCategory.mutate({ categoryId: again.id, beforeCategoryId: next });
                  },
                },
              ),
          },
        ),
    });
  };
  const allClosed = categoryIds.every((id) => !sections.isOpen(id));
  const categoryActions = (category: ChannelCategory) => {
    const actions: CategoryAction[] = [];
    if (mayCreate)
      actions.push({
        id: "new-channel",
        label: t("channelCategories.newChannelHere"),
        icon: "plus",
        run: () => onNewChannel(category.id),
      });
    if (manages)
      actions.push({
        id: "rename",
        label: t("channelCategories.rename"),
        icon: "edit",
        run: () => setRenaming(category),
      });
    actions.push({
      id: "fold",
      label: allClosed ? t("channelCategories.expandAll") : t("channelCategories.collapseAll"),
      icon: "list",
      run: () => sections.setAll(categoryIds, allClosed),
    });
    if (manages)
      actions.push(
        {
          id: "new-category",
          label: t("channelCategories.newCategory"),
          icon: "layers",
          run: () => onNewCategory(),
        },
        {
          id: "delete",
          label: t("channelCategories.delete"),
          description: t("channelCategories.deleteDesc"),
          icon: "trash",
          danger: true,
          run: () => deleteCategory(category),
        },
      );
    return actions;
  };

  // A pinned row stays put: it doesn't drag, and nothing drops on it.
  const row = (c: Channel, top = false) => {
    // Discord's marks: something new lights the row (a pill on its left edge, the name in full ink) with how many
    // messages wait, in a quiet count; only a mention of me gets the red one. Muted, it rests dim whatever comes, but a
    // mention still shows.
    const unread = looksUnread(c);
    const mentions = c.mentionCount ?? 0;
    const link = (
      <Link
        key={c.id}
        to="/org/$orgId/c/$channelId"
        params={{ orgId, channelId: c.id }}
        className="sidebar__item"
        title={c.displayName ? `${channelTitle(c)} · #${c.name}` : `#${c.name}`}
        data-kind="channel"
        data-unread={unread}
        data-muted={c.muted || undefined}
        {...(top
          ? {}
          : {
              "data-drop": dropMark(`channel:${c.id}`),
              draggable: categories.data !== undefined && mayChange(c),
              onDragStart: (e: DragEvent) => startDrag(e, { kind: "channel", id: c.id }),
              onDragEnd: endDrag,
              onDragOver: (e: DragEvent) => overChannel(e, c),
              onDrop: drop,
            })}
        onMouseEnter={() => onPrefetch(c.id)}
        onFocus={() => onPrefetch(c.id)}
        onClick={() => markOpen(c.id)}
        {...channelMenu(c)}
      >
        {/* Who spoke last stands for a client's room only: any other group is its photo or the "#", never a person's
            face (`groupFaces`). */}
        {faces && c.lastMessage && isClientRoom(c) ? (
          <ClientFaces last={c.lastMessage} rightHandId={faces.rightHandId} />
        ) : c.icon ? (
          // Its photo, like a group's picture, where the "#" goes (and on the rail, where its initials go).
          <ChannelPhoto icon={c.icon} className="sidebar__channel-photo" />
        ) : (
          <>
            <Icon name="channel" className="sidebar__channel-icon" />
            <span className="sidebar__channel-abbr" aria-hidden="true">
              {channelInitials(channelTitle(c))}
            </span>
          </>
        )}
        {faces && c.lastMessage ? (
          <span className="sidebar__item-text">
            <span className="sidebar__item-label ac-captop">{channelTitle(c)}</span>
            <span className="sidebar__item-role">{lastLine(c.lastMessage)}</span>
          </span>
        ) : (
          <span className="sidebar__item-label">{channelTitle(c)}</span>
        )}
        {mentions > 0 ? (
          <UnreadCount count={mentions} mentions />
        ) : unread ? (
          <UnreadCount count={c.unreadCount ?? 0} quiet />
        ) : (
          top && <PinnedMark />
        )}
      </Link>
    );
    // On hover or focus, like Discord's invite and settings: who manages the channel adds members or opens its details.
    if (!mayChange(c)) return link;
    const open = (ask: "details" | "add") => () => {
      requestChannelDetails(c.id, ask);
      void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId: c.id } });
    };
    return (
      <div key={c.id} className="sidebar__row" data-unread={unread} data-acts={2}>
        {link}
        <span className="sidebar__row-acts">
          <RowAction icon="personAdd" label={t("shell.sidebarMenu.addMembers")} onClick={open("add")} />
          <RowAction icon="cog" label={t("shell.sidebarMenu.channelSettings")} onClick={open("details")} />
        </span>
      </div>
    );
  };
  const addButton = (categoryId: string | null, label: string) =>
    mayCreate ? (
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        icon="plus"
        className="sidebar__section-add"
        aria-label={label}
        title={label}
        onClick={() => onNewChannel(categoryId)}
      />
    ) : null;
  const dialogs = (
    <>
      <RenameCategoryDialog category={renaming} onOpenChange={(open) => !open && setRenaming(null)} />
      <MoveChannelDialog channel={moving} onOpenChange={(open) => !open && setMoving(null)} canCreate={manages} />
    </>
  );
  const mentions = channels.reduce((n, c) => n + (c.isMember ? (c.mentionCount ?? 0) : 0), 0);

  return (
    <>
      <SidebarSection
        id="channels"
        // A personal workspace's are its group conversations (ADR 0159); a team's are its clients' rooms when it has
        // any, else its groups (docs/adr/doug-0055-redesign-vidro.md).
        label={
          !clientsKnown
            ? t("common.loadingList")
            : team
              ? (org.chatPrefs?.groupsName ?? t("shell.channels"))
              : t(modeKey(org, "shell.channels"))
        }
        pending={!clientsKnown}
        sections={sections}
        className="sidebar__section--part"
        headProps={headProps}
        summary={mentions > 0 && <UnreadCount count={mentions} mentions />}
        action={<SectionAdd label={t(modeKey(org, "shell.sidebarMenu.addToChannels"))} entries={addEntries} />}
        // The channels with no category take a channel dragged out of one.
        drop={shown.length > 0 ? { "data-drop": dropMark("loose"), onDragOver: overLoose, onDrop: drop } : undefined}
      >
        {loading && <SidebarSkeleton count={3} label={t("common.loadingList")} />}
        {pinnedChannels.map((c) => row(c, true))}
        {pinnedChannels.length > 0 && (loose.length > 0 || shown.length > 0) && <div className="sidebar__pins-end" />}
        {looseClients.map((c) => row(c))}
        {/* The groups that are no client's, under their own word unless the section already says it. */}
        {looseGroups.length > 0 && (
          <>
            {(org.chatPrefs?.groupsName ?? t("shell.channels")) !== t("shell.channels") && (
              <p className="sidebar__subhead">{t("shell.channels")}</p>
            )}
            {looseGroups.map((c) => row(c))}
          </>
        )}
        {/* A personal workspace with no group conversation yet (ADR 0159): a row to create the first; after it, the
            header's + does. */}
        {isPersonal(org) && mayCreate && !loading && all.length === 0 && (
          <button type="button" className="sidebar__item sidebar__new-channel" onClick={() => onNewChannel(null)}>
            <Icon name="plus" className="sidebar__channel-icon" />
            <span className="sidebar__item-label">{t("shell.sidebarMenu.newChannelPersonal")}</span>
          </button>
        )}
        {others.length > 0 && (
          <Menu
            label={t(modeKey(org, "shell.otherChannels"))}
            trigger={
              <button type="button" className="sidebar__item" data-kind="channel">
                <Icon name="lock" />
                <span className="sidebar__item-label">{t(modeKey(org, "shell.otherChannels"))}</span>
                <CountChip className="sidebar__count">{others.length}</CountChip>
              </button>
            }
          >
            {others.map((c) => (
              <MenuItem
                key={c.id}
                icon="lock"
                onSelect={() => void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId: c.id } })}
              >
                {channelTitle(c)}
              </MenuItem>
            ))}
          </Menu>
        )}
      </SidebarSection>
      {shown.map((category) => {
        const actions = categoryActions(category);
        return (
          <SidebarSection
            key={category.id}
            id={`${CATEGORY_KEY}${category.id}`}
            label={category.name}
            sections={sections}
            className="sidebar__section--category"
            drop={{ onDragOver: (e) => overCategoryBody(e, category), onDrop: drop }}
            headProps={
              {
                draggable: manages,
                "data-drop": dropMark(`${CATEGORY_KEY}${category.id}`),
                onDragStart: (e) => startDrag(e, { kind: "category", id: category.id }),
                onDragEnd: endDrag,
                onDragOver: (e) => overCategory(e, category),
                onDrop: drop,
                ...entityMenu(() => [
                  { kind: "header", label: category.name },
                  ...actions.map(
                    (a): MenuEntry => ({
                      kind: "item",
                      id: a.id,
                      label: a.label,
                      icon: a.icon,
                      danger: a.danger,
                      run: a.run,
                    }),
                  ),
                ]),
              } as HTMLAttributes<HTMLDivElement>
            }
            action={
              <>
                {addButton(category.id, t("channelCategories.newChannelIn", { name: category.name }))}
                <Menu
                  align="start"
                  label={t("channelCategories.options", { name: category.name })}
                  trigger={
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      icon="more"
                      className="sidebar__section-add"
                      aria-label={t("channelCategories.options", { name: category.name })}
                    />
                  }
                >
                  {actions.map((a) => (
                    <Fragment key={a.id}>
                      {a.id === "new-category" && <MenuSeparator />}
                      <MenuItem icon={a.icon} danger={a.danger} description={a.description} onSelect={a.run}>
                        {a.label}
                      </MenuItem>
                    </Fragment>
                  ))}
                </Menu>
              </>
            }
          >
            {inCategory(category.id).map((c) => row(c))}
          </SidebarSection>
        );
      })}
      {dialogs}
    </>
  );
}

/** The tools whose line in More has a personal workspace's words (ADR 0159); the others' fit both. */
type PersonalWhat = Exclude<SidebarItem, "routines" | "drive" | "waiting" | "portal">;
const hasPersonalWhat = (id: SidebarItem): id is PersonalWhat =>
  id !== "routines" && id !== "drive" && id !== "waiting" && id !== "portal";

/**
 * More: the tools the person keeps out of the list, in a panel beside the sidebar (so nothing below moves), each with a
 * line on what it is for, then "Personalizar a barra lateral". The one opened from it stays in sight under it (CSS
 * shows only the active row).
 */
function MoreTools({
  items,
  row,
  countOf,
  hiddenCount = 0,
  onCustomize,
  home = false,
}: {
  items: SidebarItem[];
  row: (id: SidebarItem) => ReactNode;
  countOf: (id: SidebarItem) => ReactNode;
  hiddenCount?: number;
  onCustomize: () => void;
  /** At a personal workspace's end (ADR 0159): Início and Go to… open its list, and it opens upward. */
  home?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const personal = isPersonal(org);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        label={t("shell.more")}
        side="right"
        align={home ? "end" : "start"}
        className="sidebar__more-menu"
        trigger={
          <button ref={trigger} type="button" className="sidebar__item sidebar__more" title={t("shell.more")}>
            <Icon name="more" />
            <span className="sidebar__item-label">{t("shell.more")}</span>
            {hiddenCount > 0 && <CountBadge aria-hidden="true">{badgeCount(hiddenCount)}</CountBadge>}
            <Icon name="chevronRight" size={16} className="sidebar__more-chevron" />
          </button>
        }
      >
        {home && (
          <>
            <Link
              to="/org/$orgId/team"
              params={{ orgId: org.id }}
              className="ac-menu__item sidebar__more-item"
              onClick={() => setOpen(false)}
            >
              <Icon name="home" />
              <span className="ac-menu__label">
                {t("shell.home")}
                <span className="ac-menu__desc">{t("shell.moreWhat.homePersonal")}</span>
              </span>
            </Link>
            <button
              type="button"
              className="ac-menu__item sidebar__more-item"
              onClick={() => {
                setOpen(false);
                openPalette();
              }}
            >
              <Icon name="search" />
              <span className="ac-menu__label">{t("palette.jump")}</span>
              <span className="sidebar__goto-keys" aria-hidden="true">
                <Kbd>{modKey()}</Kbd>
                <Kbd>K</Kbd>
              </span>
            </button>
            <div className="ac-menu__separator" aria-hidden="true" />
          </>
        )}
        {items.map((id) => (
          <Link
            key={id}
            to={SIDEBAR_TOOLS[id].to}
            params={{ orgId: org.id }}
            className="ac-menu__item sidebar__more-item"
            onClick={() => setOpen(false)}
          >
            <Icon name={SIDEBAR_TOOLS[id].icon} />
            <span className="ac-menu__label">
              {t(`shell.${id}`)}
              <span className="ac-menu__desc">
                {t(personal && hasPersonalWhat(id) ? `shell.moreWhat.${id}Personal` : `shell.moreWhat.${id}`)}
              </span>
            </span>
            {countOf(id)}
          </Link>
        ))}
        <div className="ac-menu__separator" aria-hidden="true" />
        <button
          type="button"
          className="ac-menu__item sidebar__more-item"
          onClick={() => {
            setOpen(false);
            // Closing the dialog brings focus back to More, not to this line, gone with the panel.
            trigger.current?.focus();
            onCustomize();
          }}
        >
          <Icon name="settings" />
          <span className="ac-menu__label">{t("shell.customizeSidebar")}</span>
        </button>
      </Popover>
      {/* Proposals in More are a tab of Aprovações: its row lights up for them. */}
      <div className="sidebar__more-active">{items.filter((id) => id !== "proposals").map(row)}</div>
    </>
  );
}

/** A small pin at a pinned row's end, in place of its hover buttons. */
function PinnedMark() {
  const { t } = useTranslation();
  return (
    <span className="sidebar__item-meta sidebar__pinned" role="img" aria-label={t("sidebarPins.pinned")}>
      <Icon name="pin" size={14} />
    </span>
  );
}

/**
 * An agent in AGENTES (its row is its DM); while it works, a light sweep in its color runs behind the row (a pulse in
 * the rail) and the line under its name says for whom or where and how long, workspace-wide (its work for me, ADR 0084
 * addendum of 2026-11-13). For who manages agents it drags to another group (`drag`) and its right click has Mudar de
 * grupo (`menuExtra`). `live`: it works, waits or wrote to me, so a closed group still shows it.
 */
/** Doug: how many pinned agents the hero row shows; past it, a pinned agent stays in the list in its place, marked. */
const HERO_MAX = 4;

/**
 * Doug's pinned hero: the agents pinned on top as a row of big glass faces under the search,
 * each with its name under it. Each is its DM's link, with the row's own right-click menu (pin, hide, group, settings),
 * its unread count on the face and its drag into a group, so nothing the row did is lost.
 */
function PinnedHero({
  agents,
  unreadOf,
  onPrefetch,
  onOpen,
  drag,
  menuExtra,
}: {
  agents: Agent[];
  unreadOf: (agentId: string) => number;
  onPrefetch: (agentId: string) => void;
  onOpen: (agentId: string) => void;
  drag?: (agentId: string) => ReturnType<ReturnType<typeof useAgentDrag>["row"]> | undefined;
  menuExtra: (a: Agent) => MenuEntry[];
}) {
  const { t } = useTranslation();
  return (
    <ul className="sidebar__hero" aria-label={t("sidebarPins.pinned")} data-count={agents.length}>
      {agents.map((a) => (
        <HeroAgent
          key={a.id}
          agent={a}
          unread={unreadOf(a.id)}
          onPrefetch={() => onPrefetch(a.id)}
          onOpen={() => onOpen(a.id)}
          drag={drag?.(a.id)}
          menuExtra={menuExtra(a)}
        />
      ))}
    </ul>
  );
}

function HeroAgent({
  agent: a,
  unread,
  onPrefetch,
  onOpen,
  drag,
  menuExtra,
}: {
  agent: Agent;
  unread: number;
  onPrefetch: () => void;
  onOpen: () => void;
  drag?: ReturnType<ReturnType<typeof useAgentDrag>["row"]>;
  menuExtra: MenuEntry[];
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const state = useStreams((st) => agentStateIn(st, a.id));
  const busy = state !== "idle";
  const shown = useAgentPresence(a.id);
  const word = shown ? t(`presence.${shown.presence}`) : null;
  const agentEntries = useAgentMenu();
  const rowMenu = entityMenu(() => agentEntries(a, menuExtra));
  return (
    <li className="sidebar__hero-item" data-hero-agent={a.id}>
      <Link
        {...rowMenu}
        to="/org/$orgId/dm/agent/$agentId"
        params={{ orgId: org.id, agentId: a.id }}
        className="sidebar__hero-link"
        title={[a.name, a.role, busy ? t(`sky.busy.${state}`) : word].filter(Boolean).join(" · ")}
        onMouseEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={onOpen}
        data-unread={unread > 0}
        data-busy={busy}
        {...drag}
      >
        <span className="sidebar__hero-face">
          <AgentAvatar
            agentId={a.id}
            name={a.name}
            size="lg"
            presence={shown?.presence ?? null}
            presenceLabel={word ?? undefined}
            asleep={isOutOfOffice(shown?.line)}
          />
          {unread > 0 && <UnreadCount count={unread} />}
        </span>
        <span className="sidebar__hero-name">{a.name}</span>
      </Link>
    </li>
  );
}

function AgentRow({
  agent: a,
  unread,
  waitingFor,
  live,
  pinned,
  onPrefetch,
  onOpen,
  drag,
  menuExtra,
  noAi,
}: {
  agent: Agent;
  unread: number;
  /** No AI to think with yet (`aiStatus` says `no_ai`): the row says so, quietly, before its role. */
  noAi?: boolean;
  /** The offline computer it waits for (its brain runs there). */
  waitingFor?: string;
  live?: boolean;
  pinned?: boolean;
  onPrefetch: () => void;
  onOpen: () => void;
  drag?: ReturnType<ReturnType<typeof useAgentDrag>["row"]>;
  menuExtra?: MenuEntry[];
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const state = useStreams((st) => agentStateIn(st, a.id));
  const workingIn = useStreams((st) => agentWorkingIn(st, a.id));
  // Its presence from its work and its line (ADR 0084): the badge on its face, both in the row's title (no emoji in
  // the list: the line shows where the agent is opened).
  const shown = useAgentPresence(a.id);
  const work = shown?.work ?? null;
  // At work: a run this tab hears, or its work for me anywhere (work handed off in two agents' DM too).
  const busy = (state !== "idle" && !waitingFor) || work?.state === "working";
  const color = colorOf(a);
  const chip = audienceChip(t, a);
  const rowWork = conversationWork(work);
  // Background work's minutes move with the anchor's line, every half minute; its work's every minute.
  const clock = useNow(shown?.line?.kind === "work" || rowWork !== null, rowWork ? WORK_TICK_MS : 30_000);
  const word = shown ? agentFaceWord(t, shown.presence) : null;
  const line = agentLine(t, shown?.line ?? null, i18n.language);
  const dir = useDirectory(org.id);
  const channelList = useChannels(org.id).data;
  const here = workingIn ? channelList?.find((c) => c.id === workingIn)?.name : undefined;
  const channelName = (id: string) => channelList?.find((c) => c.id === id)?.name;
  const out = shown?.presence === "out" && line ? line.text : null;
  // Under its name: for whom or where it works, what it waits on, and for how long; a return it set comes after why it
  // is out. A routine at work keeps the row's normal subtitle (only the working face shows).
  const doing =
    rowWork?.state === "later" && out
      ? null
      : workLine(t, i18n.language, rowWork, { agentName: (id) => dir.agentById.get(id)?.name, channelName }, clock);
  const navigate = useNavigate();
  const agentEntries = useAgentMenu();
  const rowMenu = entityMenu(() => agentEntries(a, menuExtra));
  // Its owner and who manages it (ADR 0085 addendum of 2026-11-17): its settings on hover, like a channel's.
  const edits = managesAgent(a) || a.ownerUserId === me.user.id;
  // Listed for who manages it though it doesn't talk to them (its DM opens, `opensDm`): the line says who it talks to.
  const locked = !canTalk(a);
  const names = locked ? audienceNames(a, (id) => dir.memberById.get(id)?.name, dir.roleName) : [];
  // Working: the pixel orbit in its color beside its name (what it is on in its label and the row's title), so the
  // row never changes height.
  const working = busy || shown?.line?.kind === "work";
  const now = busy
    ? here
      ? t("sidebarAgents.workingIn", { channel: here })
      : state !== "idle"
        ? t(`sky.busy.${state}`)
        : agentFaceWord(t, "working")
    : working
      ? line?.text
      : undefined;
  // Under the name, one line of one height: its work (waiting on me, working, a wait, in line), why it is out, a return
  // it set, who it talks to when that is limited, else its role (the agent's fixed label) as a tag.
  const under =
    out ??
    (locked
      ? names.length > 1
        ? t("sidebarAgents.talksOnlyMore", { name: names[0], count: names.length - 1 })
        : names[0]
          ? t("sidebarAgents.talksOnly", { name: names[0] })
          : chip
      : noAi
        ? [t("sidebarAgents.noAi"), a.role].filter(Boolean).join(" · ")
        : a.role);
  // Its title: who it is over what it does, whole ("Ajudando a Ada · #vendas · 22 min", "Retorno às 00:32 · #vendas").
  const place =
    (work?.forAgentId || work?.state === "later") && work.channelId
      ? (work.channelName ?? channelName(work.channelId))
      : undefined;
  const doingTitle = doing
    ? [upperFirst(doing.text, i18n.language), place && `#${place}`, doing.time].filter(Boolean).join(" · ")
    : null;
  const title = doingTitle
    ? `${[a.name, a.role].filter(Boolean).join(" · ")}\n${doingTitle}`
    : [a.name, a.role, now ?? word, line?.text].filter(Boolean).join(" · ");
  const roleTag = !locked && !out;
  // The row's line as the mock (docs/adr/doug-0055-redesign-vidro.md): what it does, in lime, only while it works, and
  // without the time (the row's title keeps it); a return it set, in the quiet tone; waiting on someone or idle, its
  // muted role (the count says it waits).
  const rowDoing =
    doing &&
    (work?.state === "working" || work?.state === "later") &&
    // A line that only repeats its role is the role, muted.
    doing.text.trim().toLowerCase() !== (a.role ?? "").trim().toLowerCase()
      ? { ...doing, time: work.state === "working" ? null : doing.time }
      : null;
  return (
    <div className="sidebar__row" data-agent-row={a.id} data-live={live || undefined} data-acts={edits ? 1 : undefined}>
      <Link
        {...rowMenu}
        to="/org/$orgId/dm/agent/$agentId"
        params={{ orgId: org.id, agentId: a.id }}
        className="sidebar__item"
        title={title}
        onMouseEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={onOpen}
        data-unread={unread > 0}
        data-busy={busy}
        data-presence={shown?.presence}
        style={{ ...selectionSky(color), "--sel-glow-color": agentGradient(color)[1] } as CSSProperties}
        {...drag}
      >
        {busy && <AgentTrail color={color} />}
        {busy && <AgentGlow color={color} />}
        <AgentAvatar
          agentId={a.id}
          name={a.name}
          size="sm"
          presence={shown?.presence ?? null}
          presenceLabel={word ?? undefined}
          asleep={isOutOfOffice(shown?.line)}
          {...(waitingFor ? { state: "idle" as const, expression: "closed" as const } : {})}
        />
        <span className="sidebar__item-text">
          <span className={rowDoing || under ? "sidebar__item-label ac-captop" : "sidebar__item-label"}>
            {shownName(a.name)}
            {working && (
              <PixelSpinner
                size={14}
                color={color}
                label={state === "idle" && doingTitle ? doingTitle : now}
                className="sidebar__item-spin"
              />
            )}
          </span>
          {rowDoing ? (
            <AgentWorkLine line={rowDoing} className="sidebar__item-role" />
          ) : (
            under && <span className={cx("sidebar__item-role", roleTag && "ac-tag")}>{under}</span>
          )}
        </span>
        {unread > 0 ? (
          <UnreadCount count={unread} />
        ) : waitingFor && !rowDoing ? (
          <span className="sidebar__item-meta sidebar__waiting" title={t("outage.sidebar.tip", { name: waitingFor })}>
            <Icon name="waiting" size={14} />
            {t("outage.sidebar.waiting")}
          </span>
        ) : pinned ? (
          <PinnedMark />
        ) : (
          chip && (
            <span className="sidebar__item-meta sidebar__item-meta--audience">
              <span
                className="sidebar__lock"
                role="img"
                aria-label={chip}
                title={audienceNotice(t, a, (id) => dir.memberById.get(id)?.name, dir.roleName) || chip}
              >
                <Icon name="lock" size={14} />
              </span>
            </span>
          )
        )}
      </Link>
      {edits && (
        <span className="sidebar__row-acts">
          <RowAction
            icon="cog"
            label={t("shell.sidebarMenu.agentSettings", { name: a.name })}
            onClick={() => {
              if (requestAgentPanel(a.id, showsAdvanced(org) ? "settings" : undefined)) return;
              onOpen();
              void navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId: org.id, agentId: a.id } });
            }}
          />
        </span>
      )}
    </div>
  );
}

/**
 * The team's right hand (ADR 0137), always the first row of Agents, a plain row like any agent's: its face, its name
 * over its label as a tag ("your right hand"), a one-time "New" until its DM first opens (in this browser), and its
 * DM's unread count. It opens the
 * person's DM with it. Never sorted, pinned, dragged or hidden; a closed AGENTES still shows it.
 */
function RightHandRow({
  agent: a,
  unread,
  onPrefetch,
  onOpen,
  rail = false,
}: {
  agent: Agent;
  unread: number;
  onPrefetch: () => void;
  onOpen: () => void;
  /** In the rail its face is the Doug drawn whole, round as the others', never the square logo. */
  rail?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const seenFresh = rightHandSeen.useFresh(rightHandSeenKey(me.user.id, org.id));
  const shown = useAgentPresence(a.id);
  // Until the agents' statuses arrive the line waits (empty, its height kept): never its title and "Novo" first, then
  // "trabalhando" a moment later.
  const statusesIn = useAgentStatuses(org.id).data !== undefined;
  const fresh = seenFresh && statusesIn;
  const label = t("rightHand.label");
  const dir = useDirectory(org.id);
  const channelList = useChannels(org.id).data;
  // At work, its line says what it does, in lime and without the time (the mock's "··· relatório da semana").
  const work = shown?.work ?? null;
  const doing =
    work?.state === "working"
      ? workLine(t, i18n.language, work, {
          agentName: (id) => dir.agentById.get(id)?.name,
          channelName: (id) => channelList?.find((c) => c.id === id)?.name,
        })
      : null;
  return (
    <Link
      to="/org/$orgId/dm/agent/$agentId"
      params={{ orgId: org.id, agentId: a.id }}
      className="sidebar__item"
      title={`${a.name} · ${label}`}
      onMouseEnter={onPrefetch}
      onFocus={onPrefetch}
      onClick={onOpen}
      data-unread={unread > 0}
      data-right-hand=""
    >
      <AgentAvatar agentId={a.id} name={a.name} size="sm" presence={shown?.presence ?? null} logo={!rail} />
      <span className="sidebar__item-text">
        <span className="sidebar__item-label ac-captop">{shownName(a.name)}</span>
        {doing ? (
          // Its real step wherever the page is, as Conversas' row (`askStep`): never a bare "trabalhando" outside its DM.
          <AgentDoingLine agentId={a.id} className="sidebar__item-role" askStep />
        ) : statusesIn ? (
          <span className="sidebar__item-role ac-tag">{label}</span>
        ) : (
          <span className="sidebar__item-role" aria-hidden="true">
            {" "}
          </span>
        )}
      </span>
      {unread > 0 ? (
        <UnreadCount count={unread} />
      ) : (
        fresh &&
        !doing && (
          <span className="sidebar__item-meta sidebar__new">
            <span className="sidebar__new-dot" aria-hidden="true" />
            {t("rightHand.newDot")}
          </span>
        )
      )}
    </Link>
  );
}

/** A person under "Mensagens diretas": their face with its presence badge, the name; their line in the title (ADR 0084). */
function PersonRow({
  member: m,
  unread,
  pinned,
  onPrefetch,
  onOpen,
}: {
  member: Member;
  unread: number;
  pinned?: boolean;
  onPrefetch: () => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const shown = usePersonPresence(m.userId);
  const word = shown ? t(`presence.${shown.presence}`) : null;
  const line = shown?.status ? personLine(shown.status) : null;
  const personEntries = usePersonMenu();
  return (
    <Link
      {...entityMenu(() => personEntries(m))}
      to="/org/$orgId/dm/person/$userId"
      params={{ orgId: org.id, userId: m.userId }}
      className="sidebar__item"
      title={[m.name, word, line?.text].filter(Boolean).join(" · ")}
      data-unread={unread > 0}
      data-presence={shown?.presence}
      onMouseEnter={onPrefetch}
      onFocus={onPrefetch}
      onClick={onOpen}
    >
      <Avatar
        name={m.name}
        size="sm"
        imageUrl={m.image}
        presence={shown?.presence ?? null}
        presenceLabel={word ?? undefined}
      />
      <span className="sidebar__item-label">{m.name}</span>
      {unread > 0 ? <UnreadCount count={unread} /> : pinned && <PinnedMark />}
    </Link>
  );
}

/** A client's row (docs/adr/doug-0055-redesign-vidro.md): who spoke last, with the Doug's face over its corner. */
// Re-exported above from ./sidebar-helpers.tsx so light pages keep Sidebar out of their bundles.

/**
 * The number on a row: in red what calls on me (a DM's unread messages, mentions of me in a channel), as Discord
 * counts; a channel's other unread messages in the kit's neutral count (`quiet`).
 */
function UnreadCount({
  count,
  mentions = false,
  quiet = false,
}: {
  count: number;
  mentions?: boolean;
  quiet?: boolean;
}) {
  const { t } = useTranslation();
  const props = {
    role: "img",
    "aria-label": t(mentions ? "shell.unreadMentions" : "shell.unread", { count }),
    children: badgeCount(count),
  };
  return quiet ? (
    <CountChip className="sidebar__unread sidebar__unread--quiet" {...props} />
  ) : (
    <CountBadge className="sidebar__unread" {...props} />
  );
}

/**
 * The account button: your face with your presence badge; under the name, your line (or how you appear). It opens a
 * menu right above it: you on top (face, name, @ and how you appear, your line in a well, a plan near its limit but
 * at the lab rail's foot, where the plans are rings over the face), then
 * your status (how you appear, or what you're up to), your profile, your settings (Configurações › Sua conta) and
 * signing out. The face on top changes your photo, as Editar perfil's Trocar foto does. Deleting the account starts at
 * the bottom of Sua conta, not here beside Sair, where a slip would open it. It and adding a password keep their
 * dialogs here, in the address (`?account=delete`, `?account=password`) on any page: adding a password may ask for a
 * sign-in again, which comes back.
 *
 * In a personal workspace (`personal`, ADR 0159) it is the sidebar's top row (face, name and ▾, no foot) and its menu,
 * opening down, also holds what the workspace menu held for one person: Your account, Settings and the person's
 * workspaces. Mounted once either way: the dialogs live here.
 */
export { AccountMenu, MenuWorkspaces };

/**
 * The workspace header ("Acme · 2 membros · 3 agentes") opens the workspace's
 * full-screen menu: invite, members, connectors,
 * agents' access, skills and settings as far as the role allows, then the
 * other workspaces to switch to.
 */
function WorkspaceMenu({
  summary,
  control,
  you,
}: {
  summary: string | null;
  /** TALOS's head: the person's own card ("Você") on the same full-screen menu. */
  you?: { current: AccountActions | null };
  /** Opened from elsewhere (TALOS's head: the person's menu), with no button of its own. */
  control?: { open: boolean; onOpenChange: (open: boolean) => void; anchor: RefObject<HTMLElement | null> };
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const place = useServerPlace();
  const [ownOpen, setOwnOpen] = useState(false);
  const own = useRef<HTMLButtonElement>(null);
  const open = control?.open ?? ownOpen;
  const setOpen = control?.onOpenChange ?? setOwnOpen;
  const trigger = control?.anchor ?? own;
  return (
    <>
      {!control && (
        <button
          ref={own}
          type="button"
          className="sidebar__org-button"
          aria-haspopup="dialog"
          aria-label={t("shell.workspaceMenuOf", { name: org.name })}
          onClick={() => setOpen(true)}
        >
          <OrgMark logo={org.logo} name={org.name} className="sidebar__org-mark" />
          <span className="sidebar__org-text">
            <span className="sidebar__org-name">{org.name}</span>
            {(place || summary) && (
              <span className="sidebar__org-line">
                {/* Where it lives, before its counts: the Cloud, this computer or one's own server. */}
                {place && (
                  <span className="sidebar__org-where">
                    <Icon name={SERVER_PLACE_ICON[place]} size={14} />
                    {t(`hosting.badge.${place}`)}
                  </span>
                )}
                {summary && <span className="sidebar__org-meta">{summary}</span>}
              </span>
            )}
          </span>
          <Icon name="chevronDown" size={16} />
        </button>
      )}
      <MenuOverlay
        open={open}
        onOpenChange={setOpen}
        anchor={trigger}
        closeLabel={t("common.close")}
        // TALOS: no pixel horizon under it; the workspace's logo, or the Doug drawn by code.
        mark={<OrgMark logo={org.logo} size={82} />}
        title={org.name}
        meta={
          <>
            {/* With no button of its own (TALOS's head), where it lives is said here, before its counts. */}
            {control && place && (
              <span className="sidebar__org-where">
                <Icon name={SERVER_PLACE_ICON[place]} size={14} />
                {t(`hosting.badge.${place}`)}
              </span>
            )}
            {summary}
            {/* The agents the summary counts: the right hand isn't one of them, so no face beside "0 agents". */}
            {dir.agents.some((a) => !isRightHand(a)) && (
              <span className="sidebar__menu-crew">
                {/* The bots drawn by code, the Doug first (TALOS's chief). */}
                {[...dir.agents]
                  .filter((a) => !isRightHand(a) || a.handle === "doug")
                  .sort(
                    (x, y) =>
                      Number(y.handle === "doug" || isRightHand(y)) - Number(x.handle === "doug" || isRightHand(x)),
                  )
                  .slice(0, 4)
                  .map((a) => (
                    <AgentAvatar key={a.id} agent={a} name={a.name} size="xs" />
                  ))}
              </span>
            )}
          </>
        }
      >
        {you && <YouOptions actions={you} onDone={() => setOpen(false)} />}
        <WorkspaceMenuOptions onDone={() => setOpen(false)} />
      </MenuOverlay>
    </>
  );
}

/**
 * "Você" on the workspace's full-screen menu (TALOS's head): your face, name, @handle and how you appear, then your
 * status, profile, account settings and Sair. The dialogs live in the head's `AccountMenu`; this card runs them.
 */
function YouOptions({ actions, onDone }: { actions: { current: AccountActions | null }; onDone: () => void }) {
  const { t } = useTranslation();
  const { me } = useOrg();
  const a = actions.current;
  if (!a) return null;
  const run = (f: () => void) => () => {
    onDone();
    // After the full-screen menu is gone, so a dialog opens over the page.
    setTimeout(f, 0);
  };
  return (
    <MenuOverlayGroup heading={t("shell.you")}>
      <div className="mo-you">
        <MyFace size="lg" presence={a.who.presence} presenceLabel={a.who.presenceWord} />
        <span className="mo-you__text">
          <b className="mo-you__name">{me.user.name}</b>
          <span className="mo-you__line">
            {[a.who.handle && `@${a.who.handle}`, a.who.line ?? a.who.presenceWord].filter(Boolean).join(" · ")}
          </span>
        </span>
      </div>
      <MenuOverlayItem icon="smile" onSelect={run(a.status)}>
        {t("presence.setStatus")}
      </MenuOverlayItem>
      <MenuOverlayItem icon="edit" onSelect={run(a.profile)}>
        {t("shell.editProfile")}
      </MenuOverlayItem>
      <MenuOverlayItem icon="person" onSelect={run(a.account)}>
        {t("settings.section.account")}
      </MenuOverlayItem>
      <MenuOverlayItem icon="arrowRight" danger onSelect={run(a.signOut)}>
        {t("auth.signOut")}
      </MenuOverlayItem>
    </MenuOverlayGroup>
  );
}

/** The workspace menu's options (mounted only while open: the counts load then). */
function WorkspaceMenuOptions({ onDone }: { onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const look = useWorkspaceLook();
  const notes = workspaceNotes(t, i18n.language, me.organizations);
  const groups = useWorkspaceGroups({ orgs: me.organizations, currentOrgId: org.id });
  const api = useApi();
  const navigate = useNavigate();
  const overview = useOverview(org.id);
  const managesAgents = can(org, "manage_agents");
  const connections = useConnections(org.id);
  const skills = useSkills(org.id);
  const invite = useInviteDialog();
  const go = (section?: SettingsSection) => () => {
    onDone();
    void (section
      ? navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section } })
      : navigate({ to: "/org/$orgId/settings", params: { orgId: org.id } }));
  };
  // The workspace's invite dialog (ADR 0090), over the page this menu was opened on.
  const inviteNow = () => {
    if (invite) {
      onDone();
      invite.open();
    } else go("members")();
  };
  const newWorkspace = offersNewWorkspace(me.user.canCreateWorkspace, groups) && (
    <MenuOverlayItem
      icon="plus"
      onSelect={() => {
        onDone();
        void navigate({ to: "/onboarding" });
      }}
    >
      {t("shell.newWorkspace")}
    </MenuOverlayItem>
  );
  const addAccount = (
    <MenuOverlayItem
      icon="plus"
      description={t("shell.addAccountHint")}
      onSelect={() => {
        onDone();
        void navigate({ to: "/login", search: { add: true } });
      }}
    >
      {t("shell.addAccount")}
    </MenuOverlayItem>
  );
  let key = 0;
  const next = () => String(++key);
  return (
    <>
      <MenuOverlayGroup label={t("shell.workspaceMenuOf", { name: org.name })}>
        {can(org, "invite_people") && (
          <MenuOverlayItem icon="plus" shortcut={next()} description={t("shell.inviteHint")} onSelect={inviteNow}>
            {t("shell.invite")}
          </MenuOverlayItem>
        )}
        <MenuOverlayItem icon="members" shortcut={next()} count={overview.data?.people} onSelect={go("members")}>
          {t("shell.members")}
        </MenuOverlayItem>
        <MenuOverlayItem
          icon="plug"
          shortcut={next()}
          count={connections.data?.length || undefined}
          onSelect={go("connectors")}
        >
          {t("settings.section.connectors")}
        </MenuOverlayItem>
        {managesAgents && (
          <MenuOverlayItem icon="agent" shortcut={next()} onSelect={go("access")}>
            {t("settings.section.access")}
          </MenuOverlayItem>
        )}
        <MenuOverlayItem icon="book" shortcut={next()} count={skills.data?.length || undefined} onSelect={go("skills")}>
          {t("settings.section.skills")}
        </MenuOverlayItem>
        <MenuOverlayItem icon="settings" shortcut={next()} onSelect={go()}>
          {t("shell.workspaceSettings")}
        </MenuOverlayItem>
      </MenuOverlayGroup>
      <MenuOverlayGroup heading={t("shell.yourWorkspaces")}>
        {groups ? (
          <>
            {/* The desktop app (ADR 0154): every server's workspaces, by server, each with its unread count. */}
            {groups.map((g) => (
              <Fragment key={groupKey(g)}>
                {groups.length > 1 && !g.desktop && (
                  // Outside the app there is one server: each group is one of the browser's accounts (ADR 0183).
                  <span className="sidebar__menu-server">{g.account?.email ?? g.name}</span>
                )}
                {groups.length > 1 && g.desktop && (
                  <span className="sidebar__menu-server" data-state={g.state}>
                    <Icon name={g.cloud ? "cloud" : g.thisComputer ? "computer" : "globe"} size={14} />
                    {g.thisComputer ? t("shell.serverHere") : g.name}
                    {g.several && g.account && <em>· {g.account.email}</em>}
                    {/* Its state as words in the line, never a pill (ADR 0158): stopped, offline since, signed out. */}
                    {g.state === "offline" ? (
                      <em className="sidebar__menu-server-state">
                        ·{" "}
                        {g.thisComputer
                          ? t("shell.serverStopped")
                          : t("shell.serverOffline", {
                              time: formatTime(i18n.language, new Date(g.offlineSince ?? Date.now()).toISOString()),
                            })}
                      </em>
                    ) : g.state === "signedOut" ? (
                      <>
                        <em className="sidebar__menu-server-state">· {t("shell.serverSignedOut")} ·</em>
                        <button
                          type="button"
                          className="ac-link"
                          onClick={() => {
                            onDone();
                            void thisMac.openServer(g.server).catch(() => thisMac.otherServer().catch(() => {}));
                          }}
                        >
                          {t("shell.serverSignIn")}
                        </button>
                      </>
                    ) : (
                      !g.cloud && !g.thisComputer && <em>· {t("shell.yourServer")}</em>
                    )}
                  </span>
                )}
                {accountAlone(g) && (
                  <MenuOverlayItem
                    leading={<Avatar kind="person" name={g.account.name} size="md" />}
                    onSelect={() => {
                      onDone();
                      void announceSwitch(g.account.name, null, t);
                      void switchAccount(api, g.account.userId).catch(() => {});
                    }}
                  >
                    {g.account.name}
                  </MenuOverlayItem>
                )}
                {g.rows.map((o) => {
                  const here = g.here ? me.organizations.find((m) => m.id === o.id) : undefined;
                  const shown = look(here ? o : { ...o, id: "" }, "md", 32);
                  return (
                    <MenuOverlayItem
                      key={o.id}
                      leading={
                        // A server not answering: its last workspaces, dimmed.
                        <span className={g.state === "offline" ? "sidebar__menu-dim" : undefined}>{shown.leading}</span>
                      }
                      description={
                        here
                          ? [shown.personal ? shown.sub : t(`roles.${here.role}`), notes.get(o.id)]
                              .filter(Boolean)
                              .join(" · ") || undefined
                          : undefined
                      }
                      current={o.current}
                      hint={
                        o.current ? t("shell.youAreHere") : o.unread > 0 ? <CountChip>{o.unread}</CountChip> : undefined
                      }
                      onSelect={() => {
                        onDone();
                        if (!g.here) openElsewhere(api, g, o.id, o.name, t);
                        else if (!o.current) void navigate({ to: "/org/$orgId", params: { orgId: o.id } });
                      }}
                    >
                      {shown.name}
                    </MenuOverlayItem>
                  );
                })}
                {g.here && newWorkspace}
              </Fragment>
            ))}
            <MenuOverlaySeparator />
            {groups.some((g) => g.desktop) && (
              <MenuOverlayItem
                icon="plus"
                description={t("shell.addWorkspaceHint")}
                onSelect={() => {
                  onDone();
                  void thisMac.addWorkspace().catch(() => {});
                }}
              >
                {t("shell.addWorkspace")}
              </MenuOverlayItem>
            )}
            {addAccount}
          </>
        ) : (
          <>
            {me.organizations.map((o) => {
              const shown = look(o, "md", 32);
              return (
                <MenuOverlayItem
                  key={o.id}
                  leading={shown.leading}
                  description={
                    [shown.personal ? shown.sub : t(`roles.${o.role}`), notes.get(o.id)].filter(Boolean).join(" · ") ||
                    undefined
                  }
                  current={o.id === org.id}
                  hint={o.id === org.id ? t("shell.youAreHere") : undefined}
                  onSelect={() => {
                    onDone();
                    if (o.id !== org.id) void navigate({ to: "/org/$orgId", params: { orgId: o.id } });
                  }}
                >
                  {shown.name}
                </MenuOverlayItem>
              );
            })}
            <MenuOverlaySeparator />
            {newWorkspace}
            {addAccount}
          </>
        )}
      </MenuOverlayGroup>
    </>
  );
}
