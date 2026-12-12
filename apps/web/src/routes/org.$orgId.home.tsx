import { createFileRoute, redirect } from "@tanstack/react-router";

/** Início was removed as a destination: existing links land on Equipe instead, replacing the old history entry. */
export const Route = createFileRoute("/org/$orgId/home")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/org/$orgId/team", params, replace: true });
  },
});
