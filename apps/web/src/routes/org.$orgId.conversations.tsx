import { createFileRoute, Navigate } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { useNavDrawer } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { HomeRoster } from "@/components/widgets/HomeRoster";

/**
 * Conversas on a phone-width web app: the roster Home used to carry before Equipe became the app's front. A wide
 * window already has the conversations in its sidebar, so the place falls back to Equipe there.
 */
export const Route = createFileRoute("/org/$orgId/conversations")({
  component: function Conversations() {
    const { org } = useOrg();
    const drawer = useNavDrawer();
    if (!drawer?.compact) return <Navigate to="/org/$orgId/team" params={{ orgId: org.id }} replace />;
    return (
      <Main>
        <HomeRoster />
      </Main>
    );
  },
});
