import type { Agent, AgentBrain, AgentBrainInput } from "@talos/client";
import {
  keys,
  useAgentBrain,
  useApi,
  useCredentials,
  useModels,
  usePlatformKey,
  useRefreshModels,
  useUpdateAgent,
} from "@talos/client";
import { managesAgent } from "@talos/client/lib/audience";
import {
  type EffortLevel,
  effortLevelsOf,
  effortOf,
  effortTextOf,
  modelSetsEffort,
} from "@talos/client/lib/brain-advanced";
import {
  mayPickModel,
  modelPickerModels,
  modelPickerSave,
  modelPickerTiles,
  modelPickerUndo,
  type PickerAccount,
  type PickerBefore,
  type PickerModel,
  type PickerTile,
} from "@talos/client/lib/brain-picker";
import { errorText } from "@talos/client/lib/errors";
import { agentGrammar } from "@talos/client/lib/grammar";
import { can } from "@talos/client/lib/permissions";
import { planMeterText } from "@talos/client/lib/plan-usage";
import { modelChoices } from "@talos/client/lib/providers";
import { isRightHand } from "@talos/client/lib/right-hand";
import {
  BrainIcon,
  Button,
  cx,
  Dialog,
  EffortPixels,
  Icon,
  Input,
  Popover,
  ProviderLogo,
  planLevel,
  planLine,
  Select,
  UsageRing,
} from "@talos/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, type ReactElement, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenAgentPanel } from "@/components/agent-panel-context";
import { TeamScene } from "@/components/arrival/TeamScene";
import { useConnectAi } from "@/components/ConnectAi";
import { useOrg } from "@/components/org-context";
import { useAgentThinks } from "@/hooks/useAgentThinks";
import { fullLook, lookOf } from "@/lib/look";
import { useToast } from "@/lib/toast";
import "./model-picker.css";

/** Past this many models the list gets a search field. */
const SEARCH_FROM = 8;

/**
 * The agent's AI and model, changed in place (a DM's header, its profile card, its side panel): a button saying what
 * it thinks with, opening the picker under the agent's sky. Whoever can't change it (not an admin, not its owner)
 * reads the same words, with nothing to press.
 */
export function ModelPickerButton({
  agent,
  size = "sm",
  className,
  target,
}: {
  agent: Agent;
  size?: "sm" | "row";
  className?: string;
  /** Somewhere else the agent thinks with its own AI (a WhatsApp number): the picker reads and saves that. */
  target?: BrainTarget;
}) {
  const { t } = useTranslation();
  const { me } = useOrg();
  const own = useAgentThinks(agent);
  const thinks = target?.thinks ?? own;
  if (!thinks?.text) return null;
  const mark = thinks.mark ? <ProviderLogo id={thinks.mark} size="xs" /> : <BrainIcon kind={thinks.kind} size={14} />;
  // The team's right hand thinks with each person's own AI ("Sua IA"), set where that is: never picked here. A
  // target is another place's AI (a WhatsApp number's, doug-0004), which the right hand may have too: whoever the
  // server lets change it (`canEdit`) picks it.
  const mayPick = target ? target.view.canEdit : mayPickModel(agent, me.user.id, managesAgent(agent));
  if (!mayPick)
    return (
      <span
        className={cx("mp-label", className)}
        data-size={size}
        title={isRightHand(agent) ? undefined : t("brain.picker.readOnly")}
      >
        {mark}
        <span className="mp-label__text">{thinks.short}</span>
      </span>
    );
  return (
    <ModelPickerPopover
      agent={agent}
      {...(target ? { target } : {})}
      trigger={(open) => (
        <button
          type="button"
          className={cx("mp-trigger", className)}
          data-size={size}
          aria-label={t("brain.picker.open", { agent: agent.name })}
          aria-expanded={open}
          title={thinks.text === thinks.short ? undefined : thinks.text}
        >
          {mark}
          <span className="mp-label__text">{thinks.short}</span>
          <Icon name="chevronDown" size={14} className="mp-trigger__chevron" />
        </button>
      )}
    />
  );
}

/** The picker, opened from `trigger` (the header's button, a reply's "Escolher modelo"). */
export function ModelPickerPopover({
  agent,
  trigger,
  target,
}: {
  agent: Agent;
  trigger: (open: boolean) => ReactElement;
  target?: BrainTarget;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      label={t("brain.picker.open", { agent: agent.name })}
      className="mp"
      trigger={trigger(open)}
    >
      {open &&
        (target ? (
          <PickerBody agent={agent} view={target.view} target={target} onClose={() => setOpen(false)} />
        ) : (
          <ModelPickerPanel agent={agent} onClose={() => setOpen(false)} />
        ))}
    </Popover>
  );
}

export { ModelStandInLine } from "./ModelStandInLine";

function ModelPickerPanel({
  agent,
  onClose,
  onMore,
}: {
  agent: Agent;
  onClose: () => void;
  onMore?: (() => void) | undefined;
}) {
  const brain = useAgentBrain(useOrg().org.id, agent.id);
  if (!brain.data) return <div className="mp__loading" aria-busy="true" />;
  return <PickerBody agent={agent} view={brain.data} onClose={onClose} onMore={onMore} />;
}

/**
 * The same picker in a dialog, where the agent's own page changes its AI ("Quem pensa" in Ajustes, the IA row of its
 * front): the AIs as tiles, the account, the models and the effort, saved at once. `onMore` opens every other
 * setting (accounts, the computer, the fallback), the full "Quem pensa".
 */
export function ModelPickerDialog({
  agent,
  onClose,
  onMore,
}: {
  agent: Agent;
  onClose: () => void;
  onMore?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("aiPanel.dialog.title", agentGrammar(agent.name))}
      closeLabel={t("common.close")}
      width={440}
      bare
      className="arrival mp-dialog"
    >
      {/* Drawn as the popover is, the sky on top: its × sits on the sky, as on Connect's and Quem pensa's. */}
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        icon="close"
        className="arrival-hero__close"
        aria-label={t("common.close")}
        onClick={onClose}
      />
      <ModelPickerPanel agent={agent} onClose={onClose} onMore={onMore} />
    </Dialog>
  );
}

/**
 * What the picker reads and saves when it isn't the agent's own AI: an AI the agent thinks with somewhere else (a
 * WhatsApp number's, docs/adr/doug-0004-whatsapp-bridge.md). The agent's own stays as it is.
 */
export interface BrainTarget {
  /** The agent's brain view with this place's choice in it. */
  view: AgentBrain;
  /** The API model this place thinks with. */
  apiModel: string;
  /** The kinds this place can think with; absent: every one. */
  kinds?: readonly AgentBrain["brain"][];
  /** What the button says (`agentThinks` of this place's line). */
  thinks: { text: string; short: string; kind: Parameters<typeof BrainIcon>[0]["kind"]; mark: string | null } | null;
  /** Saves a pick: the picker's choice for a plan, or the API model. */
  apply(brain: AgentBrainInput | null, model?: string): Promise<void>;
  /** The toast after a pick. */
  saved(model: string): string;
  /** A pick acts once and saves nothing ("Tentar em outro modelo"): its toast has no Desfazer. */
  once?: boolean;
}

/**
 * What every picker does with a pick (the popover, the dialog, the lab's header): the AIs the agent can switch to,
 * a pick saved at once with Desfazer in its toast, the effort set on the AI it thinks with.
 */
export function usePicker(agent: Agent, view: AgentBrain, target?: BrainTarget) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const update = useUpdateAgent(org.id, agent.id);
  const models = useModels();
  const credentials = useCredentials(org.id, can(org, "manage_credentials"));
  const platform = usePlatformKey(org.id);
  const all = models.data?.models ?? [];
  const choices = modelChoices(
    all,
    credentials.data ?? view.keys ?? [],
    platform.data ?? false,
    target ? undefined : agent.id,
  );
  const apiModel = target?.apiModel ?? agent.model;
  const maker = target ? (target.thinks?.mark ?? undefined) : agent.brain?.maker;
  const tiles = modelPickerTiles(t, view, agent.ownerUserId, choices, apiModel, all, maker).filter(
    (x) => !target?.kinds || target.kinds.includes(x.kind),
  );
  const [busy, setBusy] = useState(false);
  const effort = effortOf(view.brain, view.effort);

  const refresh = () =>
    Promise.all(
      [keys.agentBrain(org.id, agent.id), keys.agents(org.id), keys.aiStatus(org.id)].map((queryKey) =>
        qc.invalidateQueries({ queryKey }),
      ),
    );
  const apply = async (brainInput: Parameters<typeof api.agents.setBrain>[2] | null, model?: string) => {
    if (target) return target.apply(brainInput, model);
    if (brainInput) await api.agents.setBrain(org.id, agent.id, brainInput);
    if (model !== undefined) await update.mutateAsync({ model });
  };
  const putBack = async (undo: ReturnType<typeof modelPickerUndo>) => {
    try {
      await apply(undo.brain, undo.model);
    } catch {
      toast.show(t("agentPage.work.failed"), "error");
    } finally {
      void refresh();
    }
  };
  /** True once saved. The card stays open: the model's effort is set next, right under it. */
  const pick = async (tile: PickerTile, account: PickerAccount | undefined, row: PickerModel) => {
    if (busy || row.checked || row.disabled) return false;
    const before: PickerBefore = {
      brain: view.brain,
      account: view.account,
      model: view.model,
      effort: view.effort,
      apiModel,
    };
    const saving = modelPickerSave(view, tile, account, row.value);
    setBusy(true);
    try {
      await apply(saving.brain, saving.model);
      if (target?.once) toast.show(target.saved(row.label), "success");
      else
        toast.show(
          target ? target.saved(row.label) : t("brain.picker.saved", { agent: agent.name, model: row.label }),
          "success",
          {
            label: t("brain.picker.undo"),
            run: () => void putBack(modelPickerUndo(before, saving)),
          },
        );
      return true;
    } catch (err) {
      // A one-time pick says why it was refused (no key for that model, someone else's choice).
      toast.show(target?.once ? errorText(t, err) : t("agentPage.work.failed"), "error");
      return false;
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  // Effort saves go one at a time and the last asked wins: two at once could land in either order.
  const effortQueue = useRef<{ tail: Promise<void>; last: number }>({ tail: Promise.resolve(), last: 0 });
  /** Ends once the last effort asked is saved and read back. */
  const setEffort = (tile: PickerTile, e: EffortLevel) => {
    const queue = effortQueue.current;
    const mine = ++queue.last;
    queue.tail = queue.tail.then(async () => {
      if (mine !== queue.last) return;
      try {
        await apply({ brain: tile.kind, effort: e });
      } catch {
        toast.show(t("agentPage.work.failed"), "error");
      }
      if (mine === queue.last) await refresh();
    });
    return queue.tail;
  };
  return { tiles, choices, apiModel, busy, effort, pick, setEffort };
}

/**
 * The AI whose models are open: the one the person tapped, else the one the agent thinks with. Never fixed at the first
 * render: the lists that name an API key's AI may come after it.
 */
export function useOpenTile(tiles: readonly PickerTile[]) {
  const [tapped, setTapped] = useState<string>();
  const tile = tiles.find((x) => x.key === tapped) ?? tiles.find((x) => x.current) ?? tiles[0];
  return [tile, setTapped] as const;
}

function PickerBody({
  agent,
  view,
  onClose,
  target,
  onMore,
}: {
  agent: Agent;
  view: AgentBrain;
  onClose: () => void;
  target?: BrainTarget;
  /** "Mais opções" where there is no agent panel to open (the agent's own page). */
  onMore?: (() => void) | undefined;
}) {
  const { t, i18n } = useTranslation();
  const connect = useConnectAi();
  const openPanel = useOpenAgentPanel();
  const { tiles, choices, apiModel, busy, effort, pick: pickOn, setEffort } = usePicker(agent, view, target);
  const [tile, setTileKey] = useOpenTile(tiles);
  const [accountId, setAccountId] = useState<string | null | undefined>(undefined);
  const account = tile?.accounts.find((a) => a.id === accountId) ?? tile?.accounts[0];
  const rows = tile ? modelPickerModels(t, i18n.language, view, tile, account, choices, apiModel) : [];
  const [q, setQ] = useState("");
  const shown = q.trim() ? rows.filter((r) => r.label.toLowerCase().includes(q.trim().toLowerCase())) : rows;
  const checked = rows.find((r) => r.checked);
  const effortOn = tile?.current && checked && !checked.auto && !modelSetsEffort(tile.kind, checked.value);
  const pick = (row: PickerModel) => (tile ? pickOn(tile, account, row) : undefined);
  const effortRef = useRef<HTMLDivElement>(null);
  const effortKey = effortOn && checked ? `${tile?.key}:${checked.value}` : null;
  // The effort opening under a row low in the list comes into view.
  useEffect(() => {
    if (effortKey) effortRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [effortKey]);
  const usage = account?.usage ?? null;
  const meterText = planMeterText(t, i18n.language);
  const meter = usage ? planLine(usage, meterText) : null;
  // Each AI's use around its logo: the account shown for the open tile, else the one a pick would take.
  const tileUse = (x: (typeof tiles)[number]) => {
    const of = x.key === tile?.key ? account : x.accounts[0];
    const line = of?.usage ? planLine(of.usage, meterText) : null;
    if (!line) return null;
    return {
      used: line.top?.used ?? 100,
      level: planLevel(line.top?.used ?? 0, line.state === "limited"),
      line: [line.line, line.alert].filter(Boolean).join(" · "),
      title: [line.title, line.alert].filter(Boolean).join("\n"),
    };
  };
  // An account's fullest window after its name, where a tile has several to choose from.
  const fullest = (u: typeof usage) => {
    const line = u ? planLine(u, meterText) : null;
    return line?.top ? ` · ${line.top.used}%` : "";
  };

  return (
    <div className="mp__body" aria-busy={busy || undefined}>
      <TeamScene className="mp__sky" agents={[{ id: agent.id, name: agent.name }]} lead={agent.id}>
        {tile && (
          <>
            <span className="team-scene__trail" data-state="done">
              {[0, 1, 2, 3, 4].map((n) => (
                <i key={n} style={{ "--n": n } as CSSProperties} />
              ))}
            </span>
            <span key={tile.key} className="team-scene__mark">
              <ProviderLogo id={tile.mark} size="tile" />
            </span>
          </>
        )}
      </TeamScene>
      <div className="mp__tiles">
        {tiles.map((x) => {
          const use = tileUse(x);
          return (
            <button
              key={x.key}
              type="button"
              className="mp__tile"
              aria-pressed={x.key === tile?.key}
              aria-label={use ? `${x.name}, ${use.line}` : x.name}
              title={use ? `${x.name}\n${use.title}` : x.name}
              onClick={() => {
                setTileKey(x.key);
                setAccountId(undefined);
                setQ("");
              }}
            >
              <ProviderLogo id={x.mark} size="sm" />
              {use && <UsageRing used={use.used} level={use.level} />}
            </button>
          );
        })}
        {connect && !target && (
          <button
            type="button"
            className="mp__tile mp__tile--add"
            aria-label={t("brain.picker.connect")}
            title={t("brain.picker.connect")}
            onClick={() => {
              onClose();
              connect.open({ agentId: agent.id, chat: true });
            }}
          >
            <Icon name="plus" size={16} />
          </button>
        )}
      </div>
      {tile && (
        <div className="mp__head">
          <div className="mp__who">
            <b>{tile.name}</b>
            {tile.accounts.length > 1 ? (
              <Select
                size="sm"
                className="mp__account"
                aria-label={t("brain.picker.account")}
                value={account?.id ?? ""}
                onValueChange={(v) => setAccountId(v || null)}
                options={tile.accounts.map((a) => ({
                  value: a.id ?? "",
                  label: `${a.label}${a.who ? ` · ${a.who}` : ""}${fullest(a.usage)}`,
                }))}
              />
            ) : (
              account && <span className="mp__plan">{[account.label, account.who].filter(Boolean).join(" · ")}</span>
            )}
          </div>
          {meter?.line && (
            <span className="mp__usage" data-state={meter.state} title={meter.title}>
              {[meter.line, meter.alert].filter(Boolean).join(" · ")}
            </span>
          )}
        </div>
      )}
      {rows.length > SEARCH_FROM && (
        <Input
          className="mp__search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown") return;
            e.preventDefault();
            e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".mp__model:not(:disabled)")?.focus();
          }}
          placeholder={t("brain.picker.search")}
          aria-label={t("brain.picker.search")}
        />
      )}
      <div
        className="mp__models"
        role="listbox"
        aria-label={tile?.name ?? ""}
        onKeyDown={(e) => {
          const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".mp__model:not(:disabled)")];
          if (items.length === 0) return;
          const idx = items.indexOf(e.target as HTMLButtonElement);
          if (idx < 0) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            items[(idx + 1) % items.length]?.focus();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            items[(idx - 1 + items.length) % items.length]?.focus();
          } else if (e.key === "Home") {
            e.preventDefault();
            items[0]?.focus();
          } else if (e.key === "End") {
            e.preventDefault();
            items[items.length - 1]?.focus();
          }
        }}
      >
        {(() => {
          const hasChecked = shown.some((item) => item.checked);
          return shown.map((r, i) => {
            const row = (
              <button
                key={r.value}
                type="button"
                role="option"
                tabIndex={r.checked || (!hasChecked && i === 0) ? 0 : -1}
                aria-selected={r.checked}
                className="ac-menu__item mp__model"
                data-refused={r.refused || r.disabled || undefined}
                disabled={busy || r.disabled}
                onClick={() => void pick(r)}
              >
                <span className="ac-menu__label">
                  <span className="mp__model-name">{r.label}</span>
                  {(r.auto || r.refused || r.textOnly) && (
                    <span className="ac-menu__desc">
                      {r.refused ? t("brain.picker.refused") : r.auto ? r.sub : t("brain.picker.textOnly")}
                    </span>
                  )}
                </span>
                <svg className="ac-menu__check" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="m5.5 10.5 3 3 6-7" />
                </svg>
              </button>
            );
            if (!r.checked || !effortOn || !tile) return row;
            // The chosen model and its effort on one plate: what the effort is of, right above it.
            return (
              <div key={r.value} className="mp__chosen">
                {row}
                <div className="mp__effort" ref={effortRef}>
                  <EffortPixels
                    label={t("agentPage.work.brain.effort")}
                    value={effort}
                    onValueChange={(e) => setEffort(tile, e)}
                    disabled={busy}
                    color={fullLook(lookOf(agent)).color}
                    steps={effortLevelsOf(tile.kind).map((e) => ({
                      value: e,
                      label: t(`agentPage.work.brain.efforts.${e}`),
                    }))}
                    hint={(e) => t(`agentPage.work.brain.effortText.${effortTextOf(tile.kind, e)}`)}
                    unset={t("agentPage.work.brain.efforts.none")}
                  />
                </div>
              </div>
            );
          });
        })()}
      </div>
      <div className="mp__foot">
        <small>{t("brain.picker.applies")}</small>
        <span className="mp__foot-acts">
          <RefreshModelsButton />
          {(onMore || openPanel) && !target && (
            <Button
              size="sm"
              variant="ghost"
              icon="settings"
              onClick={() => {
                // `onMore` takes the place of this picker itself (the agent page's full "Quem pensa").
                if (onMore) return onMore();
                onClose();
                openPanel?.(agent.id, "settings", "brain:more");
              }}
            >
              {t("brain.picker.more")}
            </Button>
          )}
        </span>
      </div>
    </div>
  );
}

/**
 * "Atualizar modelos" (docs/adr/doug-0150-youtube-cards.md §5): the server reads the plans' and OpenRouter's lists
 * again now, and the picker shows what they say.
 */
function RefreshModelsButton() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const refresh = useRefreshModels(org.id);
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="refresh"
      loading={refresh.isPending}
      onClick={() =>
        refresh.mutate(undefined, {
          onSuccess: () => toast.show(t("brain.picker.refreshed"), "success"),
          onError: (err) => toast.show(errorText(t, err), "error"),
        })
      }
    >
      {t("brain.picker.refresh")}
    </Button>
  );
}
