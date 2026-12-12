import { isPersonal } from "@talos/client/lib/workspace-mode";
import { Button, brandName, OPEN_LAYER, subscribeBrand } from "@talos/ui/boot";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { inDesktopApp } from "@/lib/desktop-env";
import {
  COMPACT_QUERY,
  DESKTOP_QUERY,
  NAV_ID,
  type NavDrawer,
  NavDrawerContext,
  NavToggle,
  PHONE_QUERY,
  useMediaQuery,
  useNavDrawer,
} from "./nav-id";
import { useOrg } from "./org-context";
import { PhoneNotices } from "./PhoneNotices";
import { MyFace, OrgMark } from "./ProfilePhotoView";
import { openPalette } from "./shell-events"; // Doug: not CommandMenu.tsx, see shell-events.ts
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

const LazyAccountSheet = lazy(() => import("./AccountSheet").then((m) => ({ default: m.AccountSheet })));

export { COMPACT_QUERY, DESKTOP_QUERY, NAV_ID, NavToggle, PHONE_QUERY, useMediaQuery, useNavDrawer };

/** Swipes shorter than this (px) don't close the drawer. */
const SWIPE = 48;

/**
 * The workspace navigation on narrow screens: the sidebar slides in over the
 * page. Closes on Esc, on the scrim, on a swipe to the left and whenever the
 * page changes; the page behind is inert while it's open.
 */
export function NavDrawerProvider({ children }: { children: ReactNode }) {
  const compact = useMediaQuery(COMPACT_QUERY);
  const mobileWeb = compact && !inDesktopApp();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  // Where focus goes once the page behind is reachable again.
  const restore = useRef<HTMLElement | null>(null);
  const close = useCallback((options?: { restoreFocus?: boolean }) => {
    restore.current = options?.restoreFocus ? opener.current : null;
    opener.current = null;
    setOpen(false);
  }, []);
  const show = useCallback(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  }, []);
  const toggle = useCallback(() => (open ? close({ restoreFocus: true }) : show()), [open, close, show]);

  // A new page closes it (links, the palette, redirects).
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    setOpen(false);
    opener.current = null;
  }, [pathname]);

  // Wide again: the sidebar is back in the layout.
  useEffect(() => {
    if (!compact) setOpen(false);
  }, [compact]);

  // Esc closes it, before the page sees the key (Esc in a channel would stop an agent). A menu or
  // dialog opened from the drawer closes first.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(OPEN_LAYER)) return;
      e.preventDefault();
      close({ restoreFocus: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  // Open: focus moves into the navigation, and (as a drawer) the page behind can't be reached.
  useEffect(() => {
    if (!open) return;
    const nav = document.getElementById(NAV_ID);
    nav?.focus({ preventScroll: true });
    const behind =
      compact && nav?.parentElement
        ? Array.from(nav.parentElement.children).filter(
            (el): el is HTMLElement =>
              el !== nav && el instanceof HTMLElement && !el.classList.contains("shell__scrim"),
          )
        : [];
    for (const el of behind) el.inert = true;
    return () => {
      for (const el of behind) el.inert = false;
      const back = restore.current;
      restore.current = null;
      if (back?.isConnected) back.focus();
    };
  }, [open, compact]);

  const value = useMemo<NavDrawer>(
    () => ({
      compact,
      mobileWeb,
      open,
      show,
      close,
      toggle,
      navProps: {
        id: NAV_ID,
        "data-open": open,
        tabIndex: -1,
        onClick: (e) => {
          // Following a link closes it even when the page doesn't change (the current channel).
          if (open && e.target instanceof Element && e.target.closest("a[href]")) close();
        },
        onTouchStart: (e) => {
          const t = e.touches[0];
          touch.current = t ? { x: t.clientX, y: t.clientY } : null;
        },
        onTouchEnd: (e) => {
          const start = touch.current;
          const t = e.changedTouches[0];
          touch.current = null;
          if (!open || !start || !t) return;
          const dx = t.clientX - start.x;
          if (dx < -SWIPE && Math.abs(dx) > Math.abs(t.clientY - start.y)) close();
        },
      },
    }),
    [compact, mobileWeb, open, show, close, toggle],
  );
  return <NavDrawerContext.Provider value={value}>{children}</NavDrawerContext.Provider>;
}

/**
 * A conversation's way out on a phone: a back arrow to Conversas (`/conversations`), since the floating
 * tab bar steps aside inside an open conversation. In a narrow desktop app window with a personal
 * workspace, keeps the drawer toggle.
 */
export function NavBack() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const navigate = useNavigate();
  if (!drawer?.compact) return null;
  if (!drawer.mobileWeb && isPersonal(org)) return <NavToggle />;
  return (
    <Button
      variant="ghost"
      iconOnly
      icon="chevronLeft"
      className="nav-toggle nav-back"
      aria-label={t("common.back")}
      title={t("places.conversations")}
      onClick={() => void navigate({ to: "/org/$orgId/conversations", params: { orgId: org.id } })}
    />
  );
}

/** Behind the open drawer: dims the page; a tap closes the drawer. */
export function NavScrim() {
  const { t } = useTranslation();
  const drawer = useNavDrawer();
  if (!drawer?.compact || !drawer.open) return null;
  return (
    <button
      type="button"
      className="shell__scrim"
      tabIndex={-1}
      aria-label={t("shell.closeNav")}
      onClick={() => drawer.close({ restoreFocus: true })}
    />
  );
}

/**
 * The top bar on narrow screens. On a phone browser (`mobileWeb`), every workspace shares the same
 * iPhone-like top bar: workspace switcher on the left, `+` (palette/search), the bell with what waits
 * (`PhoneNotices`) and the person's avatar on the top right opening `AccountSheet` — no duplicate
 * hamburger drawer button, since navigation lives in the single floating bottom tab bar (`PlacesTabBar`).
 */
export function ShellBar() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const drawer = useNavDrawer();
  const brand = useSyncExternalStore(subscribeBrand, brandName, brandName);
  const [account, setAccount] = useState(false);
  const [everAccount, setEverAccount] = useState(false);
  if (!drawer?.compact) return null;
  if (drawer.mobileWeb || !isPersonal(org))
    return (
      <header className="shell__bar shell__bar--brand">
        {/* The phone header: the workspace's name with its chevron opens the workspace list. */}
        <WorkspaceSwitcher brand={brand} phone />
        {/* The phone's two right actions: "+" asks or finds anything (⌘K), the avatar opens the account sheet. */}
        <span className="shell__bar-acts">
          {!drawer.mobileWeb && <NavToggle className="shell__bar-round" />}
          <Button
            variant="ghost"
            iconOnly
            icon="plus"
            className="shell__bar-round"
            aria-label={t("palette.jump")}
            onClick={openPalette}
          />
          {/* What waits on the person, out of the phone's tab bar as in the app (the owner, 4 December 2026). */}
          {drawer.mobileWeb ? <PhoneNotices /> : null}
          <button
            type="button"
            className="shell__bar-round shell__bar-me"
            aria-label={t("places.accountSheet.title")}
            title={me.user.name}
            aria-haspopup="dialog"
            aria-expanded={account}
            onClick={() => {
              setEverAccount(true);
              setAccount(true);
            }}
          >
            <MyFace size="sm" />
          </button>
        </span>
        {everAccount && (
          <Suspense fallback={null}>
            <LazyAccountSheet
              open={account}
              onOpenChange={setAccount}
              // "Trocar": the switcher's own list, once the sheet has let go of the focus.
              onSwitch={() =>
                window.setTimeout(
                  () => document.querySelector<HTMLElement>(".shell__bar .vd-wspill--phone")?.click(),
                  0,
                )
              }
            />
          </Suspense>
        )}
      </header>
    );
  return (
    <header className="shell__bar">
      <NavToggle />
      <span className="shell__bar-org">
        {isPersonal(org) ? <MyFace size="sm" /> : <OrgMark logo={org.logo} name={org.name} size={22} />}
        <span className="shell__bar-name">{isPersonal(org) ? me.user.name : org.name}</span>
      </span>
      <Button variant="ghost" iconOnly icon="search" aria-label={t("palette.jump")} onClick={openPalette} />
    </header>
  );
}
