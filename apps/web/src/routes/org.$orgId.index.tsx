import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * `/org/$orgId` is only an address for entering the workspace: Equipe is its front, and a link's request
 * (`?connect=ai`, `?account=password`) crosses with it.
 */
export const Route = createFileRoute("/org/$orgId/")({
  beforeLoad: ({ params, search }) => {
    throw redirect({ to: "/org/$orgId/team", params, search, replace: true });
  },
});
