/*
 * The connected AIs' usage on the lab's rail: one concentric gauge per account (collapsed by maker, then +N past the
 * rail's free room, and a single summary button while only API keys, API spend or credits exist). Hovering opens the
 * card with every account, window, model quota, API spend and credits, plus a shortcut to Configurações › IA e uso;
 * clicking navigates directly there. Nothing shows while nothing is connected.
 */
import { useAiAccounts, useCredentials, useMediaOverview, usePlanUsage, useWallet } from "@talos/client";
import { can } from "@talos/client/lib/permissions";
import { Icon, type PlanLevel, Popover, useHoverCard, useNow } from "@talos/ui";
import { planWindows } from "@talos/ui/plan-state";
import { useNavigate } from "@tanstack/react-router";
import { lazy, type RefObject, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useDirectory } from "@/hooks/useDirectory";
import { useNavigationSide } from "@/lib/navigation-side";
import { planMeterText } from "@/lib/plan-usage";
import { useOrg } from "../org-context";
import { usePaidMediaOn } from "../sidebar-setup-hooks";
import { useWalletOn } from "../wallet/wallet-links";
import {
  apiBudgetLevel,
  apiSpendSummary,
  buildRailUsageRows,
  hasModelLimits,
  INLINE_RING_PLACES,
  leftOf,
  paceOf,
  paceTick,
  RAIL_MIN_FREE,
  type RailAiRow,
  type RailWindow,
  RING_GEOM,
  resetIn,
  ringButtonLevel,
  ringLayout,
  ringLevel,
  ringPrimaryRow,
  ringWindows,
  START_RING_PLACES,
  worstRowLevel,
} from "./rail-usage-model";

const LazyProviderLogo = lazy(() => import("@talos/ui").then((m) => ({ default: m.ProviderLogo })));
const LazyRailUsageCard = lazy(() => import("./RailUsageCard").then((m) => ({ default: m.RailUsageCard })));

/** As long as the lab's hover cards wait before opening. */
const OPEN_MS = 250;
const CLOCK_MS = 30_000;

const LEVEL_ORDER: Record<PlanLevel, number> = {
  ok: 0,
  almost: 1,
  critical: 2,
  limited: 3,
};

const worseLevel = (a: PlanLevel, b: PlanLevel): PlanLevel => (LEVEL_ORDER[b] > LEVEL_ORDER[a] ? b : a);

function useRingSlots(rail: RefObject<HTMLElement | null> | undefined, inline: boolean, ringCount: number): number {
  const [slots, setSlots] = useState(START_RING_PLACES);

  useEffect(() => {
    if (inline) return;
    const nav = rail?.current;
    if (!nav || ringCount === 0) return;

    const measure = () => {
      if (nav.clientHeight <= 0) return;
      const navStyle = getComputedStyle(nav);
      const avail =
        nav.clientHeight -
        (Number.parseFloat(navStyle.paddingTop || "0") || 0) -
        (Number.parseFloat(navStyle.paddingBottom || "0") || 0);
      const main = nav.querySelector<HTMLElement>(".lab-rail__group:not(.lab-rail__end)");
      const wallet = nav.querySelector<HTMLElement>(".lab-rail-wallet");
      const end = nav.querySelector<HTMLElement>(".lab-rail__end");
      const mainMargin = main ? Number.parseFloat(getComputedStyle(main).marginBottom || "0") || 0 : 0;
      const walletStyle = wallet ? getComputedStyle(wallet) : null;
      const walletHeight = wallet
        ? wallet.offsetHeight +
          (Number.parseFloat(walletStyle?.marginTop || "0") || 0) +
          (Number.parseFloat(walletStyle?.marginBottom || "0") || 0)
        : 0;
      const endStyle = end ? getComputedStyle(end) : null;
      const gap = Number.parseFloat(endStyle?.rowGap || endStyle?.gap || "4") || 4;
      const sample =
        end?.querySelector<HTMLElement>(".lab-rail__button:not(.lab-rail-usage)") ??
        end?.querySelector<HTMLElement>(".lab-rail__button");
      const btnSize = sample?.offsetHeight || RING_GEOM.size;
      const usageButtons = end ? [...end.querySelectorAll<HTMLElement>(".lab-rail-usage")] : [];
      const usageHeight = usageButtons.reduce((sum, el) => sum + (el.offsetHeight || btnSize) + gap, 0);
      const fixedEndHeight = Math.max(0, (end?.offsetHeight ?? 0) - usageHeight);
      const free = avail - (main?.offsetHeight ?? 0) - mainMargin - walletHeight - fixedEndHeight - RAIL_MIN_FREE;
      const next = Math.max(1, Math.min(START_RING_PLACES, Math.floor(free / (btnSize + gap))));
      setSlots((prev) => (prev === next ? prev : next));
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const el of [
      nav,
      nav.querySelector<HTMLElement>(".lab-rail__group:not(.lab-rail__end)"),
      nav.querySelector<HTMLElement>(".lab-rail-wallet"),
      nav.querySelector<HTMLElement>(".lab-rail__end"),
    ]) {
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [rail, inline, ringCount]);

  return inline ? INLINE_RING_PLACES : slots;
}

function UsageRingSvg({ windows, level, now }: { windows: readonly RailWindow[]; level: PlanLevel; now: number }) {
  const center = RING_GEOM.size / 2;
  const outerR = (RING_GEOM.size - RING_GEOM.stroke) / 2;

  return (
    <svg viewBox={`0 0 ${RING_GEOM.size} ${RING_GEOM.size}`} className="lab-rail-usage__ring" aria-hidden="true">
      <g transform={`rotate(-90 ${center} ${center})`}>
        {windows.length === 0 ? (
          <circle
            className="lab-rail-usage__track"
            cx={center}
            cy={center}
            r={outerR}
            strokeWidth={RING_GEOM.stroke}
            data-level={level}
          />
        ) : (
          windows.map((w, i) => {
            const radius = outerR - i * RING_GEOM.spacing;
            const left = Math.min(100, leftOf(w.used));
            const wLevel = ringLevel(w.used);
            const pace = paceOf(w, now);
            const tick = pace !== null ? paceTick(radius, pace) : null;
            return (
              <g key={`${w.kind}:${w.label ?? i}`}>
                <circle
                  className="lab-rail-usage__track"
                  cx={center}
                  cy={center}
                  r={radius}
                  strokeWidth={RING_GEOM.stroke}
                  data-level={left <= 0 ? "limited" : undefined}
                />
                {left > 0 && (
                  <circle
                    className="lab-rail-usage__arc"
                    data-level={wLevel}
                    cx={center}
                    cy={center}
                    r={radius}
                    strokeWidth={RING_GEOM.stroke}
                    pathLength={100}
                    strokeDasharray={100}
                    strokeDashoffset={100 - left}
                    strokeLinecap="round"
                  />
                )}
                {tick && (
                  <line
                    className="lab-rail-usage__pace"
                    x1={tick.x1}
                    y1={tick.y1}
                    x2={tick.x2}
                    y2={tick.y2}
                    strokeWidth={1.25}
                    strokeLinecap="round"
                  />
                )}
              </g>
            );
          })
        )}
      </g>
    </svg>
  );
}

/** A ring or summary button on the rail with the breakdown hover card beside it. */
function RailCardButton({
  label,
  className,
  level,
  ring,
  inline,
  renderCard,
  onOpen,
  children,
}: {
  label: string;
  className: string;
  level?: PlanLevel;
  ring?: boolean;
  inline?: boolean;
  renderCard: (close: () => void) => React.ReactNode;
  onOpen: () => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const { right } = useNavigationSide();
  const hover = useHoverCard(OPEN_MS);

  // Looking at a ring's card: refresh live account usage (delivered via `machine.updated`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time it opens
  useEffect(() => {
    if (hover.open && ring) void api.machines.refreshAccountUsage(org.id).catch(() => undefined);
  }, [hover.open]);

  return (
    <Popover
      hover={hover}
      side={inline ? "top" : right ? "right" : "left"}
      align="end"
      sideOffset={12}
      label={t("lab.aiUsage")}
      className="lab-usage__card"
      trigger={
        <button
          type="button"
          className={`lab-rail__button lab-rail-usage ${className}`}
          data-level={level}
          data-ring={ring ? "" : undefined}
          aria-label={label}
          onClick={(e) => {
            e.preventDefault();
            hover.close();
            onOpen();
          }}
        >
          {children}
        </button>
      }
    >
      {hover.open ? renderCard(hover.close) : null}
    </Popover>
  );
}

/**
 * Connected AIs' usage on the lab's rail above Configurações: concentric remaining-capacity rings for accounts with
 * quota telemetry, collapsing by maker and into +N when vertical space tightens, or a summary button when only API
 * keys, API spend, or credits exist.
 */
function useRailUsageData() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const now = useNow(CLOCK_MS);
  const text = planMeterText(t, i18n.language, new Date(now));

  const planUsage = usePlanUsage(org.id);
  const ai = useAiAccounts(org.id);
  const keys = useCredentials(org.id, can(org, "manage_credentials")).data;
  const walletOn = useWalletOn();
  const wallet = useWallet(org.id, walletOn).data;
  const mediaOn = usePaidMediaOn() && !walletOn;
  const media = useMediaOverview(org.id, mediaOn).data;

  const { rows, ringRows, otherRows } = buildRailUsageRows({
    t,
    planUsage: planUsage.data,
    mine: ai.data,
    agents: dir.agents,
    meUserId: me.user.id,
    credentials: keys ?? [],
    now,
  });
  const apiSummary = apiSpendSummary(planUsage.data);
  const credits = walletOn
    ? wallet?.available && wallet.balance !== null
      ? wallet.balance
      : null
    : mediaOn && media
      ? media.balance
      : null;
  const creditsName = walletOn ? t("wallet.title") : t("shell.media");
  return { t, org, now, text, rows, ringRows, otherRows, apiSummary, credits, creditsName, walletOn };
}

/** Whether `RailUsage` has anything to show, for keeping Configurações › Uso under Mais when it hasn't. */
export function useRailUsageShown() {
  const { rows, apiSummary, credits } = useRailUsageData();
  return rows.length > 0 || apiSummary !== null || credits !== null;
}

export function RailUsage({ rail, inline = false }: { rail?: RefObject<HTMLElement | null>; inline?: boolean }) {
  const navigate = useNavigate();
  const { t, org, now, text, rows, ringRows, otherRows, apiSummary, credits, creditsName, walletOn } =
    useRailUsageData();
  const slots = useRingSlots(rail, inline, ringRows.length);

  if (rows.length === 0 && apiSummary === null && credits === null) return null;

  const ringLabel = (items: readonly RailAiRow[]) =>
    t("lab.aiUsageOf", {
      plans: items
        .map((r) => {
          const left = r.usage
            ? planWindows(r.usage, now).map((w) => {
                const reset = resetIn(t, w.resetsAt, now);
                const pct = t("lab.aiUsageLeft", { percent: leftOf(w.used) });
                return reset ? `${text.window(w)} ${pct} (${reset})` : `${text.window(w)} ${pct}`;
              })
            : [];
          return [
            r.name,
            ...(left.length
              ? left
              : [
                  r.apiKey
                    ? t("lab.aiUsageNoReading")
                    : r.usage?.limited || hasModelLimits(r.usage, r.provider, now)
                      ? text.limited(null)
                      : t("lab.aiUsageNoLimit"),
                ]),
          ].join(", ");
        })
        .join(", "),
    });

  const openDetails = () =>
    void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "usage" } });

  const renderCard = (close: () => void) => (
    <Suspense fallback={null}>
      <LazyRailUsageCard
        rows={rows}
        apiSummary={apiSummary}
        credits={credits}
        creditsName={creditsName}
        walletOn={walletOn}
        onOpenDetails={() => {
          close();
          openDetails();
        }}
      />
    </Suspense>
  );

  if (ringRows.length > 0) {
    const { shown, more } = ringLayout(ringRows, slots, now);
    const moreLevel = more.length > 0 ? worstRowLevel(more, now) : "ok";
    return (
      <>
        {shown.map((ring) => {
          const primary = ringPrimaryRow(ring, now);
          const windows = ringWindows(primary, now);
          const level = ringButtonLevel(ring, now);
          return (
            <RailCardButton
              key={ring.rows.map((r) => r.key).join("|")}
              ring
              inline={inline}
              className="lab-rail-usage--ring"
              level={level}
              label={`${t("lab.usage")} · ${ringLabel(ring.rows)}`}
              renderCard={renderCard}
              onOpen={openDetails}
            >
              <UsageRingSvg windows={windows} level={level} now={now} />
              <span className="lab-rail-usage__logo" aria-hidden="true">
                <Suspense fallback={null}>
                  <LazyProviderLogo id={primary.logo} size="xs" />
                </Suspense>
              </span>
            </RailCardButton>
          );
        })}
        {more.length > 0 && (
          <RailCardButton
            key="__more__"
            ring
            inline={inline}
            className="lab-rail-usage--more"
            level={moreLevel}
            label={`${t("lab.usage")} · ${ringLabel(more)}`}
            renderCard={renderCard}
            onOpen={openDetails}
          >
            <span className="lab-rail-usage__count">{`+${more.length}`}</span>
          </RailCardButton>
        )}
      </>
    );
  }

  const summaryLevel = worseLevel(worstRowLevel(otherRows, now), apiBudgetLevel(apiSummary));
  const summaryLabel =
    rows.length > 0
      ? `${t("lab.usage")} · ${ringLabel(rows)}`
      : apiSummary !== null
        ? `${t("lab.usage")} · ${t("usageViews.api.title")}`
        : t("lab.usage");

  return (
    <RailCardButton
      ring={otherRows.length > 0}
      inline={inline}
      className="lab-rail-usage--summary"
      level={summaryLevel}
      label={summaryLabel}
      renderCard={renderCard}
      onOpen={openDetails}
    >
      <Icon name="chart" />
      {summaryLevel !== "ok" && <span className="lab-rail-usage__dot" data-level={summaryLevel} aria-hidden="true" />}
    </RailCardButton>
  );
}
