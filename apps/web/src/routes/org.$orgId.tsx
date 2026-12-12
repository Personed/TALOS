import { keys, labShape, type Me, useBoot, useMe } from "@talos/client/boot";
import { membershipIn, settingUp } from "@talos/client/lib/guards";
import { can } from "@talos/client/lib/permissions";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useNavigate, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { requireUserIn } from "@/app/guards";
import { KeptChannels } from "@/chat/channel-keep-alive";
import { usePageTextSize } from "@/chat/page-text-size";
import { ArtifactViewerProvider } from "@/components/artifacts/artifact-viewer-context";
import { ConnectAiProvider } from "@/components/ConnectAiProvider";
import { ComputerDialogProvider } from "@/components/computer/ComputerDialogProvider";
import { DetailsHost } from "@/components/DetailsHost";
import { InviteDialogProvider } from "@/components/invite/InviteDialog";
import type { LeavingChannel } from "@/components/LeaveChannelDialog";
import { RefetchBar } from "@/components/LoadingPrimitives";
import { NavDrawerProvider, NavScrim, ShellBar, useNavDrawer } from "@/components/NavDrawer";
import { NewAgentProvider } from "@/components/new-agent/NewAgentDialog";
import { OrgProvider } from "@/components/org-context";
import { PlacesTabBar } from "@/components/PlacesTabBar";
import { RemoveMemberProvider } from "@/components/RemoveMember";
import { ghostOnScreen, ShellGhost } from "@/components/ShellGhost";
import { SidebarResizer } from "@/components/SidebarResizer";
import { isPaletteShortcut } from "@/components/shell-events";
import { useWebPushClear, useWebPushRefresh } from "@/components/web-push-hooks";
import { DeferredHeaderSearchProvider } from "@/hooks/DeferredHeaderSearchProvider";
import { useServerLocale } from "@/i18n";
import { useAfterBoot } from "@/lib/after-boot";
import { inDesktopApp } from "@/lib/desktop-env";
import { inExtension } from "@/lib/extension-env";
import { notePlace } from "@/lib/return-to";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { markFirstRows } from "@/lib/vitals";
import { DeferredLiveVoiceProvider } from "@/live-voice/DeferredLiveVoiceProvider";
import { DeferredRealtimeProvider } from "@/realtime/DeferredRealtimeProvider";

/** A live file's own page (`org.$orgId.drive_.$fileId`): `/org/<org>/drive/<file>`. */
const LIVE_FILE_PATH = /\/drive\/[^/]+\/?$/;
/** That page presenting (`?present`): the slide takes the window, the sidebar steps aside (ADR 0196 §9). */
const PRESENTING = /[?&]present=(true|1)(&|$)/;

const LazySidebar = lazy(() => import("@/components/Sidebar").then((m) => ({ default: m.Sidebar })));
const LazyLabSidebar = lazy(() => import("@/components/lab/LabShell").then((m) => ({ default: m.LabSidebar })));
const LazyPageRail = lazy(() => import("@/components/lab/LabShell").then((m) => ({ default: m.PageRail })));
const LazyCommandMenu = lazy(() => import("@/components/CommandMenu").then((m) => ({ default: m.CommandMenu })));
const LazyTabLinkBridge = lazy(() => import("@/components/PageBits").then((m) => ({ default: m.TabLinkBridge })));
const LazyLeaveChannelDialog = lazy(() =>
  import("@/components/LeaveChannelDialog").then((m) => ({ default: m.LeaveChannelDialog })),
);
const LazyDesktopTitleBar = lazy(() =>
  import("@/components/DesktopTitleBar").then((m) => ({ default: m.DesktopTitleBar })),
);
const LazyMenuBarActions = lazy(() => import("@/components/DesktopMenus").then((m) => ({ default: m.MenuBarActions })));
const LazyDesktopDragStrip = lazy(() =>
  import("@/components/DesktopWindow").then((m) => ({ default: m.DesktopDragStrip })),
);
const LazyNotMember = lazy(() => import("@/components/NotMember").then((m) => ({ default: m.NotMember })));
const LazySuspendedScreen = lazy(() => import("@/components/Standing").then((m) => ({ default: m.SuspendedScreen })));
const LazyDeletingBanner = lazy(() => import("@/components/Standing").then((m) => ({ default: m.DeletingBanner })));
const LazyShellTopBanners = lazy(() =>
  import("@/components/ShellDeferredBanners").then((m) => ({ default: m.ShellTopBanners })),
);
const LazyShellWorkOverlays = lazy(() =>
  import("@/components/ShellDeferredBanners").then((m) => ({ default: m.ShellWorkOverlays })),
);

/** Mounts LabSidebar immediately on desktop and only once the mobile drawer opens on compact viewports. */
function OrgLabSidebarSlot() {
  const drawer = useNavDrawer();
  if (drawer?.compact && !drawer.open) return null;
  return (
    <Suspense fallback={drawer?.compact ? null : <nav className="sidebar lab-side" aria-hidden="true" />}>
      <LazyLabSidebar />
    </Suspense>
  );
}

/** Mounts PageRail on desktop viewports only (hidden at compact mobile breakpoints). */
function OrgLabRailSlot() {
  const drawer = useNavDrawer();
  if (drawer?.compact) return null;
  return (
    <Suspense fallback={<nav className="lab-rail" aria-hidden="true" />}>
      <LazyPageRail />
    </Suspense>
  );
}

/** Loads and mounts the leave-channel confirmation dialog only once triggered. */
function LeaveChannelHost() {
  const [initial, setInitial] = useState<LeavingChannel | null>(null);
  useEffect(() => {
    if (initial) return;
    const onAsk = (e: Event) => setInitial((e as CustomEvent<LeavingChannel>).detail);
    window.addEventListener("agentes:channel-leave", onAsk);
    return () => window.removeEventListener("agentes:channel-leave", onAsk);
  }, [initial]);
  if (!initial) return null;
  return (
    <Suspense fallback={null}>
      <LazyLeaveChannelDialog initialChannel={initial} />
    </Suspense>
  );
}

/** Mounts the ⌘K palette bundle only after the shortcut or palette event fires. */
function PaletteHost() {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (loaded) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isPaletteShortcut(e)) return;
      e.preventDefault();
      setLoaded(true);
    };
    const onOpen = () => setLoaded(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("agentes:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("agentes:palette", onOpen);
    };
  }, [loaded]);
  if (!loaded) return null;
  return (
    <Suspense fallback={null}>
      <LazyCommandMenu initialOpen />
    </Suspense>
  );
}

/** The workspace shell of an organization: sidebar + page, and its WebSocket. */
export const Route = createFileRoute("/org/$orgId")({
  // Synchronous with the person in the cache (`requireUserIn`): a switch between workspaces waits for no turn.
  beforeLoad: ({ context, location, params }) => {
    const opened = (me: Me) => {
      const membership = membershipIn(me, params.orgId);
      if (!membership && storage.get(STORAGE_KEYS.lastOrg) === params.orgId) {
        storage.remove(STORAGE_KEYS.lastOrg);
      }
      // Back from its plan (`org.$orgId.onboarding.tsx`, ADR 0079) goes on to the onboarding with what it brings back.
      if (membership && settingUp(membership) && location.pathname !== `/org/${params.orgId}/onboarding`)
        throw redirect({ to: "/onboarding" });
      return { me, membership };
    };
    const me = requireUserIn(context, location.href, params.orgId);
    return me instanceof Promise ? me.then(opened) : opened(me);
  },
  component: OrgLayout,
  // Opening the workspace takes a moment (the session check): the sky rises meanwhile. In the desktop app, whose cover
  // already played the opening, the workspace's skeleton stands there at once instead (docs/adr/doug-0055-redesign-
  // vidro.md, "Abrir leve"): never an empty window between the cover and the workspace, and never a second Doug.
  pendingComponent: WorkspacePending,
  pendingMinMs: 0,
  ...(inDesktopApp() ? { pendingMs: 0 } : {}),
});

function WorkspacePending() {
  return <ShellGhost />;
}

function OrgLayout() {
  const loaded = Route.useRouteContext();
  const { orgId } = Route.useParams();
  // The cached person, so a new logo or workspace name shows at once, not at the next navigation.
  const me = useMe().data ?? loaded.me;
  const membership = membershipIn(me, orgId);
  useBoot(membership ? orgId : "");
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!membership) return;
    const hasRows = () =>
      Boolean(
        (queryClient.getQueryData<unknown[]>(keys.channels(orgId))?.length ?? 0) > 0 ||
          (queryClient.getQueryData<unknown[]>(keys.dms(orgId))?.length ?? 0) > 0,
      );
    if (hasRows()) {
      markFirstRows();
      return;
    }
    const off = queryClient.getQueryCache().subscribe(() => {
      if (!hasRows()) return;
      markFirstRows();
      off();
    });
    return off;
  }, [membership, orgId, queryClient]);
  const path = useRouterState({ select: (s) => s.location.pathname });
  const href = useRouterState({ select: (s) => s.location.href });
  // "Criar agente" is a focused flow with its own rail: no sidebar while it's open (admins only; others see why not).
  // A live file's page is a page of the app with the sidebar (ADR 0199), but presenting takes the whole window.
  const focused =
    (/\/agents\/new\/?$/.test(path) && can(membership, "create_agents")) ||
    (LIVE_FILE_PATH.test(path) && PRESENTING.test(href));
  // Notifications in this browser (ADR 0071), when already on: the server hears of them again, quietly.
  useWebPushRefresh(me.user.id);
  useServerLocale(me.user);
  // …and the ones it still shows for what was already read elsewhere close.
  useWebPushClear();
  usePageTextSize(membership?.chatPrefs);
  useEffect(() => {
    if (!membership) {
      if (storage.get(STORAGE_KEYS.lastOrg) === orgId) storage.remove(STORAGE_KEYS.lastOrg);
      return;
    }
    storage.set(STORAGE_KEYS.lastOrg, membership.id);
  }, [membership, orgId]);
  // Where "Criar agente" and the other flows go back to when left.
  useEffect(() => notePlace(href), [href]);
  // A workspace shown as being deleted that leaves `GET /me` was deleted for good: on to the person's start.
  const closing = useRef<string | null>(null);
  if (membership) closing.current = membership.deletion ? orgId : null;
  const gone = !membership && closing.current === orgId;
  // A workspace on screen that leaves `GET /me` otherwise: they were taken out of it (`membership_revoked`).
  const shown = useRef<{ id: string; name: string } | null>(null);
  if (membership) shown.current = { id: orgId, name: membership.name };
  const removedFrom = !membership && shown.current?.id === orgId ? shown.current.name : null;
  const navigate = useNavigate();
  useEffect(() => {
    if (gone) void navigate({ to: "/", replace: true });
  }, [gone, navigate]);
  // A workspace its owner reset (`org.reset` reads `GET /me` again) is theirs to set up again, as opening it would be.
  const restart = Boolean(membership && settingUp(membership)) && path !== `/org/${orgId}/onboarding`;
  useEffect(() => {
    if (restart) void navigate({ to: "/onboarding", replace: true });
  }, [restart, navigate]);
  // The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the conversations on the left, the pages
  // in a slim rail on the right, flat panes. Everyone's by default; Modo Dev keeps the full sidebar, and so does a
  // personal workspace (its own simpler sidebar, ADR 0159) and a server from before the choice (`showsAdvanced`).
  const lab = labShape(membership);
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (lab) root.dataset.shape = "lab";
    else delete root.dataset.shape;
    return () => {
      delete root.dataset.shape;
    };
  }, [lab]);
  // Taking the skeleton's place (ShellGhost): what fills the panels fades up over its shapes, the conversations first.
  const [arrives] = useState(ghostOnScreen);
  // The banners and the overlays come at the first quiet moment after the first screen (`afterBoot`).
  const deferredReady = useAfterBoot();
  // Outside the shell the app's window has no title bar: the page's top drags it.
  const strip = inDesktopApp() && (
    <Suspense fallback={null}>
      <LazyDesktopDragStrip />
    </Suspense>
  );

  if (gone) return strip || null;
  if (!membership) {
    return (
      <Suspense fallback={null}>
        <LazyNotMember me={me} orgId={orgId} removedFrom={removedFrom} strip={strip} />
      </Suspense>
    );
  }

  // Suspended: its own screen, the socket still open so lifting it brings the workspace back at once.
  if (membership.standing?.state === "suspended") {
    return (
      <OrgProvider org={membership} me={me}>
        <DeferredRealtimeProvider orgId={membership.id}>
          {strip}
          <Suspense fallback={null}>
            <LazySuspendedScreen org={membership} me={me} />
          </Suspense>
        </DeferredRealtimeProvider>
      </OrgProvider>
    );
  }

  return (
    <OrgProvider org={membership} me={me}>
      <DeferredRealtimeProvider orgId={membership.id}>
        {inExtension() && (
          <Suspense fallback={null}>
            <LazyTabLinkBridge orgId={membership.id} />
          </Suspense>
        )}
        <DeferredHeaderSearchProvider>
          <ArtifactViewerProvider>
            <NavDrawerProvider>
              {inDesktopApp() && (
                <Suspense fallback={null}>
                  <LazyDesktopTitleBar />
                  <LazyMenuBarActions orgId={membership.id} />
                </Suspense>
              )}
              {/* One invite dialog for the workspace (ADR 0090): the menu, ⌘K, Members and a channel open it. */}
              <InviteDialogProvider>
                <RemoveMemberProvider>
                  {/* Connect AI for every page, and over the new agent's dialog (ADR 0164), which sits under it. */}
                  <ConnectAiProvider>
                    {/* One new agent's dialog for every way in (ADR 0164): the sidebar, the pages and the menus. */}
                    <NewAgentProvider>
                      <div className="shell" data-shape={lab ? "lab" : undefined} data-arrives={arrives || undefined}>
                        <RefetchBar />
                        <PaletteHost />
                        <LeaveChannelHost />
                        {!focused && (
                          <>
                            <NavScrim />
                            {lab ? (
                              <OrgLabSidebarSlot />
                            ) : (
                              <Suspense fallback={null}>
                                <LazySidebar />
                              </Suspense>
                            )}
                            {/* Its edge: dragged, the sidebar's width (the owner, 28 November 2026). */}
                            <SidebarResizer shape={lab ? "lab" : "classic"} />
                            <ShellBar />
                            <PlacesTabBar />
                          </>
                        )}
                        {/* The work area: notices on top (agents paused, the workspace's computer on its way, a computer
                    the agents run on went offline), then the page. Being deleted, it reads as ever under one line that
                    says so (ADR 0088 §7), in the Criar agente flow too: its work stopped, nothing else is news. */}
                        <div className={focused ? "shell__work shell__work--bare" : "shell__work"}>
                          {membership.deletion && (
                            <Suspense fallback={null}>
                              <LazyDeletingBanner />
                            </Suspense>
                          )}
                          {deferredReady && !focused && !membership.deletion && (
                            <Suspense fallback={null}>
                              <LazyShellTopBanners />
                            </Suspense>
                          )}
                          <div className="shell__pages">
                            {/* Voice rooms and Ouvir (ADR doug-0006): a call goes on while the person moves around. */}
                            <DeferredLiveVoiceProvider>
                              <ComputerDialogProvider>
                                <DetailsHost>
                                  {deferredReady && (
                                    <Suspense fallback={null}>
                                      <LazyShellWorkOverlays focused={focused} />
                                    </Suspense>
                                  )}
                                  {/* The last conversations stay mounted beside the page, hidden (chat/channel-keep-alive.tsx). */}
                                  <KeptChannels orgId={membership.id}>
                                    <Outlet />
                                  </KeptChannels>
                                </DetailsHost>
                              </ComputerDialogProvider>
                            </DeferredLiveVoiceProvider>
                          </div>
                        </div>
                        {lab && !focused && <OrgLabRailSlot />}
                      </div>
                    </NewAgentProvider>
                  </ConnectAiProvider>
                </RemoveMemberProvider>
              </InviteDialogProvider>
            </NavDrawerProvider>
          </ArtifactViewerProvider>
        </DeferredHeaderSearchProvider>
      </DeferredRealtimeProvider>
    </OrgProvider>
  );
}
