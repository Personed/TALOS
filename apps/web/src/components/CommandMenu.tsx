import { useAuthConfig, useChannels, useVideoReviews, useWikiTree } from "@talos/client";
import { AGENT_SECTIONS, AGENT_TABS, PERSONAL_AGENT_TABS } from "@talos/client/lib/agent-edit";
import { canTalk, listsAgent, managesAgent, opensDm } from "@talos/client/lib/audience";
import { joinable } from "@talos/client/lib/channel-access";
import { channelTitle } from "@talos/client/lib/channel-name";
import { setDraftFor } from "@talos/client/lib/drafts";
import { can, makesAgents } from "@talos/client/lib/permissions";
import { settingsSectionNameKey } from "@talos/client/lib/personal-view";
import { isRightHand } from "@talos/client/lib/right-hand";
import { portalHere } from "@talos/client/lib/sidebar-items";
import { labShape, showsAdvanced } from "@talos/client/lib/simple-mode";
import { isPersonal, modeKey } from "@talos/client/lib/workspace-mode";
import { Avatar, CommandPalette, Icon, type PaletteItem } from "@talos/ui";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useInviteDialog } from "@/components/invite/InviteDialog";
import { useMarketplaceWords } from "@/components/marketplace/words";
import { NewChannelDialog } from "@/components/NewChannelDialog";
import { useNewAgent } from "@/components/new-agent/NewAgentDialog";
import { useOrg } from "@/components/org-context";
import { ChannelPhoto, MyFace, OrgMark } from "@/components/ProfilePhoto";
import { useHiddenTools, useMediaOn } from "@/components/SidebarSetup";
import { useReviewWords } from "@/components/video-review/words";
import { useDirectory } from "@/hooks/useDirectory";
import { type ThemePreference, useTheme } from "@/lib/theme";
import { SETTINGS_SECTIONS } from "@/pages/settings-sections";

import { isPaletteShortcut, openPalette } from "./shell-events";

// Re-export so existing callers (`@/components/CommandMenu`) keep working while shell chrome stays small.
export { isPaletteShortcut, openPalette };

/**
 * The ⌘K palette: go to any channel, agent, person, page or settings section,
 * change something (the theme, a new channel or agent), or ask an agent (opens
 * its DM with the text in the composer). Typing also finds each agent's own
 * options: its tabs, its settings and "Change AI model".
 */
export function CommandMenu({ initialOpen = false }: { initialOpen?: boolean } = {}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id);
  const server = useAuthConfig().data;
  const hiddenTools = useHiddenTools();
  const mediaOn = useMediaOn();
  const reviewsQuery = useVideoReviews(org.id);
  const reviewsOn = reviewsQuery.isSuccess && !hiddenTools.includes("review");
  const reviewWords = useReviewWords();
  const marketplace = useMarketplaceWords();
  const navigate = useNavigate();
  const invite = useInviteDialog();
  const newAgent = useNewAgent();
  const theme = useTheme();
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [open, setOpen] = useState(initialOpen);
  // The wiki only when the palette is open (no request on every page).
  const wiki = useWikiTree(org.id, open);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isPaletteShortcut(e)) return;
      e.preventDefault();
      setOpen((o) => !o);
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("agentes:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("agentes:palette", onOpen);
    };
  }, []);

  const goTo = t("palette.goTo");
  const items = useMemo<PaletteItem[]>(() => {
    const orgId = org.id;
    const list: PaletteItem[] = [];
    for (const c of channels.data ?? []) {
      if (!c.isMember && !joinable(c)) continue;
      list.push({
        key: `c:${c.id}`,
        group: goTo,
        // Its display name when it has one, found by its name (`#name`) too.
        label: c.displayName ? channelTitle(c) : `#${c.name}`,
        keywords: c.displayName ? `#${c.name}` : undefined,
        // A personal workspace calls its channels group conversations (ADR 0159).
        sub: t(modeKey(org, "palette.channel")),
        mark: c.icon ? <ChannelPhoto icon={c.icon} /> : <Icon name="channel" size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId: c.id } }),
      });
    }
    // An agent goes to its DM: only one whose DM opens for me (`opensDm`, ADR 0085 addendum of 2026-11-17). One I only
    // edit is among its own options below, on its page.
    for (const a of dir.agents) {
      if (!opensDm(a)) continue;
      list.push({
        key: `a:${a.id}`,
        group: goTo,
        label: a.name,
        sub: a.role ? t("palette.agentRole", { role: a.role }) : t("palette.agent"),
        keywords: a.handle,
        mark: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
        onSelect: () => void navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId, agentId: a.id } }),
      });
    }
    for (const m of dir.members) {
      if (m.userId === me.user.id) continue;
      list.push({
        key: `p:${m.userId}`,
        group: goTo,
        label: m.name,
        sub: t("palette.person"),
        keywords: `${m.handle} ${m.email}`,
        mark: <Avatar size="sm" name={m.name} imageUrl={m.image} />,
        onSelect: () => void navigate({ to: "/org/$orgId/dm/person/$userId", params: { orgId, userId: m.userId } }),
      });
    }
    // The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the pages it has no place for stay
    // out of the palette too (their addresses still open them), and a note opens in Memória.
    const lab = labShape(org);
    const LAB_OUT: readonly string[] = [
      "waiting",
      "approvals",
      "proposals",
      "task-manager",
      "dashboards",
      "ai",
      "members",
    ];
    const toolAllowed = (k: string) => !hiddenTools.includes(k);
    const pages = [
      { key: "home", to: "/org/$orgId/team", icon: "home" as const, label: t("shell.home") },
      { key: "notifications", to: "/org/$orgId/notifications", icon: "bell" as const, label: t("shell.notifications") },
      ...(toolAllowed("dashboards")
        ? [{ key: "dashboards", to: "/org/$orgId/dashboards", icon: "chart" as const, label: t("dashboards.title") }]
        : []),
      ...(toolAllowed("waiting")
        ? [{ key: "waiting", to: "/org/$orgId/waiting", icon: "question" as const, label: t("shell.waiting") }]
        : []),
      // Only in the workspace the server's approval portal is (ADR 9001 §18).
      ...(portalHere(org, server?.approvalPortal) && toolAllowed("portal")
        ? [{ key: "portal", to: "/org/$orgId/portal", icon: "approve" as const, label: t("shell.portal") }]
        : []),
      ...(toolAllowed("approvals")
        ? [{ key: "approvals", to: "/org/$orgId/approvals", icon: "waiting" as const, label: t("shell.approvals") }]
        : []),
      ...(toolAllowed("proposals")
        ? [{ key: "proposals", to: "/org/$orgId/proposals", icon: "bulb" as const, label: t("shell.proposals") }]
        : []),
      ...(toolAllowed("issues")
        ? [{ key: "issues", to: "/org/$orgId/issues", icon: "issues" as const, label: t("shell.issues") }]
        : []),
      ...(toolAllowed("kanban")
        ? [{ key: "kanban", to: "/org/$orgId/kanban", icon: "table" as const, label: t("shell.kanban") }]
        : []),
      ...(reviewsOn
        ? [{ key: "review", to: "/org/$orgId/review", icon: "video" as const, label: reviewWords.title }]
        : []),
      ...(mediaOn && toolAllowed("media")
        ? [{ key: "media", to: "/org/$orgId/media", icon: "image" as const, label: t("shell.media") }]
        : []),
      ...(toolAllowed("routines")
        ? [{ key: "routines", to: "/org/$orgId/routines", icon: "routines" as const, label: t("shell.routines") }]
        : []),
      ...(toolAllowed("taskManager")
        ? [
            {
              key: "task-manager",
              to: "/org/$orgId/task-manager",
              icon: "stageProgress" as const,
              label: t("taskManager.title"),
            },
          ]
        : []),
      ...(toolAllowed("calendar")
        ? [
            { key: "calendar", to: "/org/$orgId/calendar", icon: "calendar" as const, label: t("shell.calendar") },
            // Reuniões (docs/adr/doug-0127-meetings-hub.md): shown wherever the calendar is.
            { key: "meetings", to: "/org/$orgId/meetings", icon: "video" as const, label: "Reuniões" },
          ]
        : []),
      ...(toolAllowed("drive")
        ? [{ key: "drive", to: "/org/$orgId/drive", icon: "drive" as const, label: t("shell.drive") }]
        : []),
      ...(toolAllowed("wiki")
        ? [
            {
              key: "wiki",
              to: lab ? "/org/$orgId/memory" : "/org/$orgId/wiki",
              icon: "book" as const,
              label: t("shell.wiki"),
            },
          ]
        : []),
      ...(toolAllowed("team")
        ? [{ key: "team", to: "/org/$orgId/team", icon: "agent" as const, label: t("shell.team") }]
        : []),
      { key: "ai", to: "/org/$orgId/ai", icon: "bolt" as const, label: t("aiPanel.title") },
      { key: "members", to: "/org/$orgId/members", icon: "members" as const, label: t("shell.members") },
      { key: "search", to: "/org/$orgId/search", icon: "search" as const, label: t("shell.searchWorkspace") },
    ];
    for (const p of pages) {
      // Modo Dev keeps every page in the palette (addendum 2026-12-08: its bar is everyone's, its options its own).
      if (lab && !showsAdvanced(org) && LAB_OUT.includes(p.key)) continue;
      list.push({
        key: `g:${p.key}`,
        group: goTo,
        label: p.label,
        sub: t("palette.page"),
        mark: <Icon name={p.icon} size={16} />,
        // Every page here takes only the org id.
        onSelect: () => void navigate({ to: p.to as "/org/$orgId/issues", params: { orgId } }),
      });
    }
    if (!hiddenTools.includes("marketplace"))
      list.push({
        key: "g:marketplace",
        group: goTo,
        label: marketplace.title,
        sub: t("palette.page"),
        keywords: "marketplace bots skills",
        mark: <Icon name="store" size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/marketplace", params: { orgId } }),
      });
    if (me.organizations.length > 1) {
      const switchGroup = t("shell.switchOrg");
      for (const o of me.organizations) {
        if (o.id === orgId) continue;
        list.push({
          key: `org:${o.id}`,
          group: switchGroup,
          label: o.name,
          keywords: switchGroup,
          mark: <OrgMark logo={o.logo} name={o.name} size={18} />,
          onSelect: () => void navigate({ to: "/org/$orgId/team", params: { orgId: o.id } }),
        });
      }
    }
    for (const p of wiki.data ?? []) {
      list.push({
        key: `w:${p.slug}`,
        group: goTo,
        label: p.title,
        sub: p.folder ? `${t("palette.wikiPage")} · ${p.folder}` : t("palette.wikiPage"),
        keywords: p.tags.join(" "),
        mark: <Icon name="book" size={16} />,
        onSelect: () =>
          void (lab
            ? navigate({ to: "/org/$orgId/memory", params: { orgId }, search: { note: p.slug } })
            : navigate({ to: "/org/$orgId/wiki/$slug", params: { orgId, slug: p.slug } })),
      });
    }
    if (can(org, "edit_wiki"))
      list.push({
        key: "w:new",
        group: goTo,
        label: t("palette.wikiNew"),
        sub: t("shell.wiki"),
        keywords: t("palette.newWikiKeywords"),
        mark: <Icon name="plus" size={16} />,
        onSelect: () =>
          void (lab
            ? navigate({ to: "/org/$orgId/memory", params: { orgId }, search: { new: true } })
            : navigate({ to: "/org/$orgId/wiki", params: { orgId }, search: { new: "" } })),
      });
    // Each agent's own options, only for a typed query ("ada model", "instructions").
    const agentsGroup = t("palette.agents");
    // A personal workspace's bar has fewer tabs (ADR 0159); "advanced" is where its sections land, not a place to name.
    const tabs = AGENT_TABS.filter(
      (tab) => tab !== "advanced" && (!isPersonal(org) || (PERSONAL_AGENT_TABS as readonly string[]).includes(tab)),
    );
    for (const a of dir.agents) {
      if (!listsAgent(org, a)) continue;
      const mark = <AgentAvatar agentId={a.id} size="sm" name={a.name} />;
      const keywords = [a.handle, t("palette.agentKeywords")].join(" ");
      const params = { orgId, agentId: a.id };
      // Who manages the agent changes everything; its owner who thinks, its look, audience and computer (the server's
      // rules, per agent: ADR 0085 addendum of 2026-11-17).
      const manages = managesAgent(a);
      const edits = manages || a.ownerUserId === me.user.id;
      if (edits)
        list.push({
          key: `am:${a.id}`,
          group: agentsGroup,
          label: t("palette.agentOption", { name: a.name, what: t("palette.changeModel") }),
          keywords: [keywords, t("palette.changeModelKeywords")].join(" "),
          mark,
          searchOnly: true,
          // The Painel de IA, with this agent's "Trocar a IA" open (docs/adr/doug-0017-agents-lean.md).
          onSelect: () => void navigate({ to: "/org/$orgId/ai", params: { orgId }, search: { agent: a.id } }),
        });
      for (const tab of tabs)
        list.push({
          key: `at:${a.id}:${tab}`,
          group: agentsGroup,
          label: t("palette.agentOption", {
            name: a.name,
            what: tab === "overview" ? t("palette.agentPage") : t(`agentPage.tabs.${tab}`),
          }),
          keywords,
          mark,
          searchOnly: true,
          onSelect: () =>
            void navigate({
              to: "/org/$orgId/agents/$agentId",
              params,
              // The page as it opens for "Página"; every other tab is in Ajustes.
              search: { tab: tab === "overview" ? undefined : tab },
            }),
        });
      if (!edits) continue;
      for (const sec of AGENT_SECTIONS) {
        // "Quem pensa" is the model item above; archiving is for who manages the agent; the right hand's page has no
        // "Quem pode editar" (its workings are the product's, ADR 0137).
        if (sec === "brain" || (sec === "danger" && !manages) || (sec === "editors" && isRightHand(a))) continue;
        list.push({
          key: `as:${a.id}:${sec}`,
          group: agentsGroup,
          label: t("palette.agentOption", { name: a.name, what: t(`agentPage.settings.${sec}`) }),
          keywords,
          mark,
          searchOnly: true,
          onSelect: () =>
            void navigate({ to: "/org/$orgId/agents/$agentId", params, search: { tab: "settings", sec } }),
        });
      }
    }
    const settingsGroup = t("palette.settingsGroup");
    for (const s of SETTINGS_SECTIONS) {
      if (!s.allowed(org, server)) continue;
      // Every section, by the name its settings list shows (a personal workspace's About you, ADR 0159), found by its
      // usual name too, and by what it holds ("time zone", "key").
      const label = t(settingsSectionNameKey(org, s.id));
      const usual = t(`settings.section.${s.id}`);
      list.push({
        key: `s:${s.id}`,
        group: settingsGroup,
        label,
        keywords: [
          s.id,
          label === usual ? "" : usual,
          t("palette.settingsKeywords"),
          t(`settings.sectionText.${s.id}`, { defaultValue: "" }),
          s.id === "usage" ? t("palette.keysKeywords") : "",
          s.id === "account" ? t("palette.accountKeywords") : "",
        ].join(" "),
        mark: s.id === "account" ? <MyFace size="xs" /> : <Icon name={s.icon} size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/settings/$section", params: { orgId, section: s.id } }),
      });
    }
    // The theme, changed right here (the one not in use now).
    const themes: [ThemePreference, string][] = [
      ["system", t("shell.themeSystem")],
      ["light", t("shell.themeLight")],
      ["dark", t("shell.themeDark")],
    ];
    for (const [value, name] of themes) {
      if (value === theme.preference) continue;
      list.push({
        key: `th:${value}`,
        group: settingsGroup,
        label: t("palette.themeOption", { theme: name }),
        keywords: [t("palette.themeKeywords"), t("palette.settingsKeywords")].join(" "),
        mark: <Icon name="bulb" size={16} />,
        onSelect: () => theme.setPreference(value),
      });
    }
    // Things to make: a channel, an agent.
    if (can(org, "create_channels"))
      list.push({
        key: "do:channel",
        group: t("palette.actions"),
        label: t("palette.newChannel"),
        keywords: [t(modeKey(org, "palette.channel")), t("palette.createKeywords")].join(" "),
        mark: <Icon name="plus" size={16} />,
        onSelect: () => setCreatingChannel(true),
      });
    if (makesAgents(org))
      list.push({
        key: "do:agent",
        group: t("palette.actions"),
        label: t("shell.createAgent"),
        keywords: [t("palette.agent"), t("palette.createKeywords")].join(" "),
        mark: <Icon name="plus" size={16} />,
        // One dialog for every way in (ADR 0164); outside the shell, the full form.
        onSelect: () =>
          newAgent ? newAgent.open() : void navigate({ to: "/org/$orgId/agents/new", params: { orgId } }),
      });
    // Things to do, not places: the workspace's invite dialog (ADR 0090).
    if (invite && can(org, "invite_people"))
      list.push({
        key: "do:invite",
        group: t("palette.actions"),
        label: t("shell.invite"),
        sub: t("palette.inviteSub"),
        keywords: t("palette.inviteKeywords"),
        mark: <Icon name="plus" size={16} />,
        onSelect: () => invite.open(),
      });
    // Cargos' "Criar cargo" (ADR 0085), for who manages them.
    if (can(org, "manage_roles"))
      list.push({
        key: "do:role",
        group: t("palette.actions"),
        label: t("rolesPage.create"),
        sub: t("settings.section.roles"),
        keywords: t("palette.roleKeywords"),
        mark: <Icon name="plus" size={16} />,
        onSelect: () =>
          void navigate({
            to: "/org/$orgId/settings/$section",
            params: { orgId, section: "roles" },
            search: { create: 1 },
          }),
      });
    return list;
  }, [
    channels.data,
    wiki.data,
    dir.agents,
    dir.members,
    me.user.id,
    me.organizations,
    org,
    server,
    hiddenTools,
    mediaOn,
    reviewsOn,
    reviewWords.title,
    marketplace.title,
    navigate,
    t,
    goTo,
    invite,
    newAgent,
    theme,
  ]);

  // "Pedir a um agente": the agents I can talk to, with what was typed.
  const askable = useMemo(() => dir.agents.filter((a) => canTalk(a)), [dir.agents]);
  const extra = useCallback(
    (q: string): PaletteItem[] => {
      const text = q.trim();
      if (!text) return [];
      const searchItem: PaletteItem = {
        key: `search:${text}`,
        group: goTo,
        label: `${t("searchPage.label")} “${text}”`,
        sub: t("searchPage.kinds.message"),
        mark: <Icon name="search" size={16} />,
        onSelect: () => void navigate({ to: "/org/$orgId/search", params: { orgId: org.id }, search: { q: text } }),
      };
      // "theo, resume a semana" → just Theo; otherwise the first three.
      const named = askable.filter((a) => text.toLowerCase().startsWith(a.name.toLowerCase()));
      const targets = (named.length > 0 ? named : askable).slice(0, 3);
      const asks = targets.map((a) => {
        const body = named.length > 0 ? text.slice(a.name.length).replace(/^[\s,:]+/, "") : text;
        return {
          key: `ask:${a.id}`,
          group: t("palette.ask"),
          label: t("palette.askLabel", { name: a.name, text: body || text }),
          sub: t("palette.newConversation"),
          mark: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
          onSelect: () => {
            setDraftFor(`agent:${a.id}`, body || text);
            void navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId: org.id, agentId: a.id } });
          },
        };
      });
      // Called by name ("theo, resume a semana"), Enter asks that agent; otherwise it searches.
      return named.length > 0 ? [...asks, searchItem] : [searchItem, ...asks];
    },
    [askable, goTo, navigate, org.id, t],
  );

  return (
    <>
      <NewChannelDialog open={creatingChannel} onOpenChange={setCreatingChannel} />
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        items={items}
        extra={extra}
        label={t("palette.open")}
        placeholder={t("palette.placeholder")}
        listLabel={t("palette.results")}
        emptyText={(q) => t("palette.empty", { q })}
      />
    </>
  );
}
