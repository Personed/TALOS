import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import "./command-center.css";

/** TALOS Command Center: the product's six operating sections. */
export function CommandCenterNav({ orgId, summary }: { orgId: string; summary?: string }) {
  const { t } = useTranslation();
  return (
    <nav
      className="command-center"
      aria-label={t("brand.commandCenter.sections", { defaultValue: "Command center sections" })}
    >
      <Link className="command-center__item command-center__item--active" to="/org/$orgId/team" params={{ orgId }}>
        <span>{t("brand.commandCenter.operationalOverview", { defaultValue: "Operational Overview" })}</span>
        {summary && <small>{summary}</small>}
      </Link>
      <Link className="command-center__item" to="/org/$orgId/team" params={{ orgId }}>
        <span>{t("brand.commandCenter.agents", { defaultValue: "Agents" })}</span>
      </Link>
      <Link className="command-center__item" to="/org/$orgId/task-manager" params={{ orgId }}>
        <span>{t("brand.commandCenter.tasks", { defaultValue: "Tasks" })}</span>
      </Link>
      <Link className="command-center__item" to="/org/$orgId/ai" params={{ orgId }}>
        <span>{t("brand.commandCenter.runtime", { defaultValue: "Runtime" })}</span>
      </Link>
      <Link className="command-center__item" to="/org/$orgId/notifications" params={{ orgId }}>
        <span>{t("brand.commandCenter.activity", { defaultValue: "Activity" })}</span>
      </Link>
      <Link className="command-center__item" to="/org/$orgId/settings" params={{ orgId }}>
        <span>{t("brand.commandCenter.settings", { defaultValue: "Settings" })}</span>
      </Link>
    </nav>
  );
}
