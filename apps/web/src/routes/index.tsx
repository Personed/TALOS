import { authConfigQuery, meQuery } from "@talos/client/boot";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { landingIn, showsCompanyRequests } from "@/app/guards";
import { inDesktopApp } from "@/lib/desktop-env";
import { showWorkspace } from "@/lib/start";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { CompaniesPage } from "@/pages/CompaniesPage";

/**
 * Entry point: signed in, the last organization's Equipe or onboarding;
 * signed out, the company landing page on a server that shows it (the same `/empresas` page, ADR doug-0033), and
 * sign-in everywhere else: in the desktop app, with an `?open=`, on a server's first run, or on agentes.chat's own servers (their landing page
 * is its own site, `LANDING_URL`). Sign-in itself always lives at `/login`. `?open=jev` (the desktop app's Jev row) goes
 * on to Settings › AI accounts, where the server's owner finds Jev's key, after signing in if need be. `?open=password`
 * (the desktop app's "Add a password") opens the add-a-password dialog in the workspace (`?account=password`).
 * `?open=devices` (the desktop app's expired pair link) goes on to Settings › Devices, where a new link is made.
 */
export const Route = createFileRoute("/")({
  validateSearch: (search: Record<string, unknown>): { open?: "jev" | "password" | "devices" } =>
    search.open === "jev" || search.open === "password" || search.open === "devices" ? { open: search.open } : {},
  beforeLoad: async ({ context, search, preload }) => {
    const me = await context.queryClient.ensureQueryData(meQuery(context.api));
    if (!me) {
      const config = await context.queryClient.ensureQueryData(authConfigQuery(context.api));
      if (!search.open && !config.firstRun && !inDesktopApp() && (await showsCompanyRequests(context))) return;
      throw redirect({ to: "/login", ...(search.open ? { search: { redirect: `/?open=${search.open}` } } : {}) });
    }
    const landing = await landingIn(context, me, storage.get(STORAGE_KEYS.lastOrg));
    if (!landing) throw redirect({ to: "/login" });
    if ("to" in landing) throw redirect({ to: landing.to });
    if (search.open === "jev") {
      throw redirect({
        to: "/org/$orgId/settings/$section",
        params: { orgId: landing.orgId, section: "usage" },
        hash: "jev",
      });
    }
    if (search.open === "devices") {
      throw redirect({
        to: "/org/$orgId/settings/$section",
        params: { orgId: landing.orgId, section: "devices" },
      });
    }
    if (search.open === "password") {
      throw redirect({ to: "/org/$orgId", params: { orgId: landing.orgId }, search: { account: "password" } as never });
    }
    if (!preload) showWorkspace(null);
    // Equipe is the app's one front: no start preference or removed Home route gets a redirect in between.
    throw redirect({ to: "/org/$orgId/team", params: { orgId: landing.orgId }, replace: true });
  },
  component: CompaniesPage,
});
