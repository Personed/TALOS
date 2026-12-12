import type { FormerAgent } from "@talos/client";
import { useAgentGroups, useAiStatus, useChannels, useFormerAgents, useTeam, useUnarchiveAgent } from "@talos/client";
import { errorText } from "@talos/client/lib/errors";
import { agentGrammar } from "@talos/client/lib/grammar";
import { can, makesAgents } from "@talos/client/lib/permissions";
import { isRightHand } from "@talos/client/lib/right-hand";
import { modeKey } from "@talos/client/lib/workspace-mode";
import { Button, Card, EmptyState, Icon, PageHeader, Segmented } from "@talos/ui";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { CommonInstructionsDialog } from "@/components/CommonInstructionsCard";
import { DeleteAgentDialog } from "@/components/DeleteAgentDialog";
import { ErrorState, LoadingCards } from "@/components/Loading";
import { useMarketplaceWords } from "@/components/marketplace/words";
import { useOrg } from "@/components/org-context";
import { TeamTemplatesDialog } from "@/components/TeamPlan";
import { TeamNow } from "@/components/team/TeamNow";
import { useDirectory } from "@/hooks/useDirectory";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { useQuietAfter } from "@/lib/after-boot";
import { useToast } from "@/lib/toast";
import "./team.css";
import { CreateAgentButton } from "@/components/new-agent/CreateAgentTrigger";
import { TEAM_VIEWS, type TeamView } from "./team-views";

const LazyTeamAgenda = lazy(() => import("@/components/TeamAgenda").then((m) => ({ default: m.TeamAgenda })));
const LazyTeamChart = lazy(() => import("@/components/team/TeamChart").then((m) => ({ default: m.TeamChart })));
const LazyTeamList = lazy(() => import("@/components/team/TeamList").then((m) => ({ default: m.TeamList })));
const LazyTeamMap = lazy(() => import("@/components/team/TeamMap").then((m) => ({ default: m.TeamMap })));
const LazyTeamSectors = lazy(() => import("@/components/team/TeamSectors").then((m) => ({ default: m.TeamSectors })));
const LazyTeamUsage = lazy(() => import("@/components/team/TeamUsage").then((m) => ({ default: m.TeamUsage })));

/**
 * Equipe (ADR 0148): one page, six views of the same people, agents and setores. It opens on "Seu time agora"
 * (docs/adr/doug-0017-agents-lean.md), the team's front: who coordinates, what each agent does now and what waits on
 * you. Lista, Organograma (who reports to whom), Mapa (one column per channel, as the team works), Setores and
 * Governança e uso are one tab away, in the address (`?view=`).
 */
export function TeamPage({ view, onView }: { view: TeamView; onView: (view: TeamView) => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const team = useTeam(org.id);
  const sectors = useAgentGroups(org.id);
  const channels = useChannels(org.id);
  const groups = sectors.data ?? [];
  const dir = useDirectory(org.id);
  // Asked with the page, so every view says at once whether an agent can work.
  useAiStatus(org.id);
  const data = team.data;
  const agents = data?.agents.filter((a) => !isRightHand(dir.agentById.get(a.id))) ?? [];
  // Archived agents have no page: who manages each one brings it back, or deletes it for good (ADR 0082), here; the
  // server's `canManage` on it (ADR 0085 addendum of 2026-11-17), so someone's private agent stays out of reach.
  const former = useFormerAgents(org.id);
  const archived = (former.data ?? []).filter((a) => !a.deleted && a.canManage === true);
  const [deleting, setDeleting] = useState<FormerAgent | null>(null);
  const [commonOpen, setCommonOpen] = useState(false);
  // A workspace with no team has its way to the ready-made ones here too (the whole Doug team first where offered).
  const [templates, setTemplates] = useState(false);
  const canEditCommon = can(org, "configure") || can(org, "manage_agents");
  const restore = useUnarchiveAgent(org.id);
  const toast = useToast();
  const restoreAgent = (a: FormerAgent) =>
    restore.mutate(a.id, {
      onSuccess: () => toast.show(t("team.restored", agentGrammar(a.name))),
      onError: (e) => toast.show(errorText(t, e), "error"),
    });
  // Setores and the map read these two: before they answer, "no setor yet" or "no channel yet" would be a lie.
  const lookups = [sectors, channels];
  const lookupFailed = lookups.find((q) => q.isError && !q.data);
  const shown = view !== "usage" && data && agents.length > 0 && lookups.every((q) => q.data) ? data : null;
  // The agenda is below the team's live picture: let that first paint happen before its bundle and queries start.
  const agendaReady = useQuietAfter(Boolean(shown) && view === "now");
  const noAgents = view !== "usage" && !!data && agents.length === 0;
  const look = useRightHandLook();
  const marketplace = useMarketplaceWords();
  // Its words match its button: one who may not make agents now (a workspace being deleted) reads a viewer's.
  const maker = makesAgents(org);
  // The empty state takes over the head's buttons: one way in, in the middle of the page.
  const makes = maker && (
    <>
      <Button asChild icon="archiveBox">
        <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "import" }}>
          {t("shell.importAgents")}
        </Link>
      </Button>
      {!org.hiddenTools?.includes("marketplace") && (
        <Button asChild icon="sparkle">
          <Link to="/org/$orgId/marketplace" params={{ orgId: org.id }}>
            {marketplace.title}
          </Link>
        </Button>
      )}
      <CreateAgentButton />
    </>
  );
  return (
    <div className="page team">
      <PageHeader
        title={view === "now" ? t("teamNow.title") : t("team.title")}
        count={
          !!data &&
          [
            t("team.people", { count: dir.members.length }),
            t("team.agents", { count: agents.length }),
            t("team.sectorsCount", { count: groups.length }),
          ].join(" · ")
        }
        actions={
          <>
            {canEditCommon && (
              <Button icon="document" onClick={() => setCommonOpen(true)}>
                {t("commonInstructions.shortTitle")}
              </Button>
            )}
            {!noAgents && makes}
            <Button asChild icon="bolt">
              <Link to="/org/$orgId/ai" params={{ orgId: org.id }}>
                {t("aiPanel.title")}
              </Link>
            </Button>
          </>
        }
      >
        <Segmented
          value={view}
          onValueChange={onView}
          label={t("team.viewLabel")}
          options={TEAM_VIEWS.map((v) => ({ value: v, label: t(`team.view.${v}`) }))}
        />
      </PageHeader>
      {view !== "usage" &&
        (team.isLoading || (data && agents.length > 0 && !lookupFailed && lookups.some((q) => q.isPending))) && (
          <LoadingCards count={2} />
        )}
      {view !== "usage" && team.isError && !data && (
        <ErrorState error={team.error} onRetry={() => void team.refetch()} />
      )}
      {view !== "usage" && data && agents.length > 0 && lookupFailed && (
        <ErrorState error={lookupFailed.error} onRetry={() => void lookupFailed.refetch()} />
      )}
      {maker && <TeamTemplatesDialog open={templates} onClose={() => setTemplates(false)} />}
      {noAgents && (
        <EmptyState
          size="page"
          agent={look}
          title={t(maker ? "team.emptyTitle" : "team.emptyViewerTitle")}
          actions={
            makes && (
              <>
                <Button icon="members" onClick={() => setTemplates(true)}>
                  {t(modeKey(org, "teamPlan.start.templates"))}
                </Button>
                {makes}
              </>
            )
          }
        >
          {t(maker ? "team.empty" : "team.emptyViewer")}
        </EmptyState>
      )}
      {shown && view === "now" && (
        <>
          <TeamNow team={shown} />
          {/* Início's team agenda belongs with the team now that Equipe is the app's front. */}
          {agendaReady && (
            <Suspense fallback={null}>
              <LazyTeamAgenda />
            </Suspense>
          )}
        </>
      )}
      {shown && view !== "now" && view !== "usage" && (
        <Suspense fallback={null}>
          {view === "list" && <LazyTeamList team={shown} groups={groups} />}
          {view === "chart" && <LazyTeamChart team={shown} groups={groups} />}
          {view === "map" && <LazyTeamMap team={shown} />}
          {view === "sectors" && <LazyTeamSectors team={shown} groups={groups} />}
        </Suspense>
      )}
      {view === "usage" && (
        <Suspense fallback={null}>
          <LazyTeamUsage />
        </Suspense>
      )}
      {view === "list" && archived.length > 0 && (
        <Card className="team-archived">
          <div className="team-archived__head">
            <Icon name="archive" size={16} />
            <h2>{t("team.archived")}</h2>
          </div>
          {archived.map((a) => (
            <div key={a.id} className="team-archived__row ac-mediarow ac-mediarow--row">
              <span className="ac-mediarow__face">
                <AgentAvatar agentId={a.id} size="sm" name={a.name} />
              </span>
              <span className="ac-mediarow__head">
                <b>{a.name}</b>
                {a.role && <span className="ac-mediarow__meta">{a.role}</span>}
              </span>
              <span className="ac-mediarow__end ac-mediarow__end--wrap ac-acts">
                <Button
                  size="sm"
                  variant="ghost"
                  icon="undo"
                  aria-label={t("team.restoreAction", agentGrammar(a.name))}
                  disabled={restore.isPending}
                  onClick={() => restoreAgent(a)}
                >
                  {t("team.restore")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="trash"
                  aria-label={t("agentPage.delete.action", agentGrammar(a.name))}
                  onClick={() => setDeleting(a)}
                >
                  {t("agentPage.delete.button")}
                </Button>
              </span>
            </div>
          ))}
        </Card>
      )}
      <DeleteAgentDialog agent={deleting} onClose={() => setDeleting(null)} />
      <CommonInstructionsDialog open={commonOpen} onClose={() => setCommonOpen(false)} />
    </div>
  );
}
