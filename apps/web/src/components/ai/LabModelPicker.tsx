import type { Agent, AgentBrain, BrainScope } from "@talos/client";
import { keys, useAgentBrain, useApi } from "@talos/client";
import { managesAgent } from "@talos/client/lib/audience";
import {
  type EffortLevel,
  effortLevelsOf,
  effortOf,
  effortTextOf,
  modelSetsEffort,
} from "@talos/client/lib/brain-advanced";
import {
  mayChangeAi,
  mayPickModel,
  modelPickerModels,
  modelPickerUndo,
  type PickerAccount,
} from "@talos/client/lib/brain-picker";
import { agentGrammar } from "@talos/client/lib/grammar";
import { planMeterText } from "@talos/client/lib/plan-usage";
import { isAuto, providerLabel } from "@talos/client/lib/providers";
import { isRightHand, thinksWithLine } from "@talos/client/lib/right-hand";
import {
  BrainIcon,
  Button,
  cx,
  EffortSlider,
  Icon,
  InfoHint,
  Input,
  Popover,
  ProviderLogo,
  planLevel,
  planLine,
  Segmented,
  UsageRing,
  useMotionCue,
} from "@talos/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChangeAiDialogHost } from "@/components/ai/ChangeAiDialogHost";
import { usePlanHold } from "@/components/ai/plan-hold";
import { useConnectAi } from "@/components/ConnectAi";
import { useOrg } from "@/components/org-context";
import { useAgentThinks } from "@/hooks/useAgentThinks";
import { useToast } from "@/lib/toast";
import { type BrainTarget, useOpenTile, usePicker } from "./ModelPicker";
import "./lab-model-picker.css";

/**
 * The lab's header picker (docs/adr/doug-0045-simple-mode.md, the lab's shape): one pill saying "<model> <effort>"
 * after the maker's logo, opening a wide dropdown under it (the owner's layout, 9 December 2026): on the left the AIs
 * the agent can use as a grid of logos, the account it thinks with and its use; on the right the chosen AI's models,
 * grouped by account. A pick saves at once (`usePicker`, the same save and Desfazer
 * as every picker) and leaves the card open: the model first, then its effort, which opens right under the checked
 * row, the two on one plate. Whoever can't change the agent reads the same pill,
 * with nothing to press and why in its tip.
 *
 * The team's right hand thinks with each person's own AI (ADR 0137 §11, the `mine` scope): every member opens the
 * pill and picks among their own plans, the pick and Desfazer reaching only their conversation with it, and goes back
 * to the workspace's AI from the card's foot. Whoever manages its workspace AI can pick that model here too.
 */
export function LabModelPickerButton({ agent, className }: { agent: Agent; className?: string }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const thinks = useAgentThinks(agent);
  const mayPick = isRightHand(agent) || mayPickModel(agent, me.user.id, managesAgent(agent));
  const brain = useAgentBrain(org.id, agent.id, mayPick);
  const [open, setOpen] = useState(false);
  const [browsing, setBrowsing] = useState<BrainScope>();
  const [changing, setChanging] = useState(false);
  // The right hand's workspace AI is changed from here too, by whoever the server lets (`mayChangeAi`).
  const changesWorkspace = isRightHand(agent) && mayChangeAi(agent, me.user.id, managesAgent(agent));
  const view = brain.data;
  const followsWorkspace = changesWorkspace && view?.brain === "model";
  const scope = browsing ?? (followsWorkspace ? "workspace" : "mine");
  const workspace = useAgentBrain(
    org.id,
    agent.id,
    followsWorkspace || (changesWorkspace && open && scope === "workspace"),
    false,
    "workspace",
  );
  if (!thinks?.text) return null;
  // `brainLine`'s short line is "<AI> · <model>" (its `beside`). With the maker's logo in front, the pill says the
  // model alone and its effort beside it, "Opus 5.5 Alto" (the owner's reference, 9 December 2026); without a logo
  // it keeps "<AI>/<model>", so the AI is still named. The full line stays in its tip and label.
  const words = pillWords(thinks.short, thinks.mark ? providerLabel(thinks.mark) : null, t("brain.auto.label"));
  // The header describes the active model, even while browsing the other scope.
  const active = followsWorkspace && workspace.data?.scope === "workspace" ? workspace.data : view;
  // A Gemini slug's own level is the effort that runs ("Gemini 4 Neon Alto"), never the stored one (`brainLine`).
  const effort =
    thinks.level ??
    (active && !isAuto(active.brain === "model" ? agent.model : active.model)
      ? effortOf(active.brain, active.effort)
      : null);
  const effortText = effort ? t(`agentPage.work.brain.efforts.${effort}`) : null;
  const named = [thinks.text, thinks.level ? null : effortText].filter(Boolean).join(" · ");
  const face = (
    <>
      {thinks.mark ? <ProviderLogo id={thinks.mark} size="xs" /> : <BrainIcon kind={thinks.kind} size={14} />}
      <span className="mpl-trigger__text">{words}</span>
      {effortText && <span className="mpl-trigger__effort">{effortText}</span>}
    </>
  );
  if (!mayPick)
    return (
      <span className={cx("mpl-trigger", className)} data-readonly="" title={`${named}\n${t("brain.picker.readOnly")}`}>
        {face}
      </span>
    );
  return (
    <>
      {changing && <ChangeAiDialogHost agent={agent} onClose={() => setChanging(false)} />}
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) setBrowsing(undefined);
          setOpen(next);
        }}
        side="bottom"
        align="end"
        sideOffset={8}
        label={t("brain.picker.open", { agent: agent.name })}
        className="mpl"
        trigger={
          <button
            type="button"
            className={cx("mpl-trigger", className)}
            aria-label={`${t("brain.picker.open", { agent: agent.name })}: ${named}`}
            aria-expanded={open}
            title={named}
          >
            {face}
            <Icon name={open ? "chevronUp" : "chevronDown"} size={14} className="mpl-trigger__chevron" />
          </button>
        }
      >
        {open &&
          (!view ? (
            <div className="mpl__loading" aria-busy="true" />
          ) : changesWorkspace ? (
            <ManagedHandPicker
              key={agent.id}
              agent={agent}
              personal={view}
              scope={scope}
              setScope={setBrowsing}
              workspace={workspace}
              onClose={() => setOpen(false)}
              onMore={() => {
                setOpen(false);
                setChanging(true);
              }}
            />
          ) : (
            <LabPickerBody
              agent={agent}
              view={view}
              scope={isRightHand(agent) ? "mine" : undefined}
              onClose={() => setOpen(false)}
            />
          ))}
      </Popover>
    </>
  );
}

/** Open on the AI answering this DM. Inspecting the other scope never changes either choice. */
function ManagedHandPicker({
  agent,
  personal,
  scope,
  setScope,
  workspace,
  onClose,
  onMore,
}: {
  agent: Agent;
  personal: AgentBrain;
  scope: BrainScope;
  setScope: (scope: BrainScope) => void;
  workspace: ReturnType<typeof useAgentBrain>;
  onClose: () => void;
  onMore: () => void;
}) {
  const { t } = useTranslation();
  const view = scope === "mine" ? personal : workspace.data;
  const editable = workspace.data?.scope === "workspace" && workspace.data.canEdit && !workspace.isError;
  return (
    <div className="mpl__scoped">
      <div className="mpl__scope">
        <Segmented<BrainScope>
          size="sm"
          label={t("brain.picker.open", { agent: agent.name })}
          value={scope}
          onValueChange={setScope}
          options={[
            { value: "mine", label: t("rightHand.settings.groupMine") },
            { value: "workspace", label: t("rightHand.settings.groupWorkspace") },
          ]}
        />
        {scope === "workspace" && editable && (
          <Button variant="ghost" size="sm" onClick={onMore}>
            {t("brain.picker.more")}
          </Button>
        )}
      </div>
      {scope === "workspace" && workspace.isPending ? (
        <div className="mpl__loading" aria-busy="true" />
      ) : !view?.canEdit || (scope === "workspace" && !editable) ? (
        <div className="mpl__head mpl__empty">
          <span className="mpl__sub">{t(workspace.isError ? "common.loadFailed" : "common.notAllowed")}</span>
          {scope === "workspace" && workspace.isError && (
            <Button size="sm" onClick={() => void workspace.refetch()}>
              {t("common.retry")}
            </Button>
          )}
        </div>
      ) : (
        <LabPickerBody key={scope} agent={agent} view={view} scope={scope} onClose={onClose} />
      )}
    </div>
  );
}

/**
 * The pill's words from `brainLine`'s short line ("<AI> · <model>", "Automático · <AI>" or an API model's label).
 * Beside the maker's logo (`maker`, its name) the AI goes unsaid: the model alone ("Opus 5.5"), "Automático", or an
 * API model's label without the maker's name in front ("Claude Sonnet 5.5" reads "Sonnet 5.5"). With no logo the AI
 * stays named, "<AI>/<model>".
 */
export function pillWords(short: string, maker: string | null, auto: string) {
  const [first = short, ...rest] = short.split(" · ");
  if (!maker) return rest.length ? `${first}/${rest.join(" · ")}` : first;
  if (first === auto) return auto;
  if (rest.length) return rest.join(" · ");
  return first.startsWith(`${maker} `) ? first.slice(maker.length + 1) : first;
}

/** Up and down (and left and right) move focus along `selector` inside the list the key was pressed in. */
function moveAlong(e: KeyboardEvent<HTMLElement>, selector: string, keys: readonly string[]) {
  const step = e.key === keys[0] ? -1 : e.key === keys[1] ? 1 : 0;
  if (!step) return null;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)].filter((x) => !x.hasAttribute("disabled"));
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = items[(at + step + items.length) % items.length];
  if (!next) return null;
  e.preventDefault();
  next.focus();
  return next;
}

function LabPickerBody({
  agent,
  view,
  onClose,
  scope,
}: {
  agent: Agent;
  view: AgentBrain;
  onClose: () => void;
  scope?: BrainScope | undefined;
}) {
  const { t, i18n } = useTranslation();
  const connect = useConnectAi();
  const hand = useHandTarget(agent, view, onClose, scope);
  const picker = usePicker(agent, view, hand?.target);
  const { choices, apiModel, effort, pick, setEffort } = picker;
  const busy = picker.busy || Boolean(hand?.busy);
  // API keys belong to the workspace. A personal pick can only use a signed-in plan.
  const tiles = scope === "mine" ? picker.tiles.filter((x) => x.kind !== "model") : picker.tiles;
  const [tile, setTileKey] = useOpenTile(tiles);
  const [q, setQ] = useState("");
  const meterText = planMeterText(t, i18n.language);

  // One group per account of a plan (its name as the heading), one for an API provider's key.
  const groups = !tile
    ? []
    : (tile.kind === "model"
        ? [{ key: "key", name: providerLabel(tile.provider ?? ""), account: undefined as PickerAccount | undefined }]
        : tile.accounts.map((a) => ({ key: a.id ?? "own", name: a.label, account: a as PickerAccount | undefined }))
      ).map((g) => ({
        ...g,
        rows: modelPickerModels(t, i18n.language, view, tile, g.account, choices, apiModel),
      }));
  const needle = q.trim().toLowerCase();
  const shown = groups
    .map((g) => ({ ...g, rows: needle ? g.rows.filter((r) => r.label.toLowerCase().includes(needle)) : g.rows }))
    .filter((g) => g.rows.length);
  // The row just picked is checked at once, before the saved brain comes back, so the effort opens under it now.
  const [picked, setPicked] = useState<{ tile: string; key: string } | null>(null);
  const pickedHere = picked && picked.tile === tile?.key ? picked.key : null;
  const isChecked = (g: { key: string }, r: { value: string; checked: boolean }) =>
    pickedHere ? pickedHere === `${g.key}:${r.value}` : r.checked;
  const savedKey = groups.flatMap((g) => g.rows.filter((r) => r.checked).map((r) => `${g.key}:${r.value}`))[0];
  useEffect(() => {
    if (picked && savedKey === picked.key) setPicked(null);
  }, [picked, savedKey]);
  const checked = groups.flatMap((g) => g.rows.filter((r) => isChecked(g, r)))[0];
  const effortOn = Boolean(
    tile && (tile.current || pickedHere) && checked && !checked.auto && !modelSetsEffort(tile.kind, checked.value),
  );
  const optionsRef = useRef<HTMLDivElement>(null);
  useMotionCue(optionsRef, tile?.key, "tab");
  const effortRef = useRef<HTMLDivElement>(null);
  const effortKey = effortOn && checked ? checked.value : null;
  // The effort opening under a row low in the list comes into view.
  useEffect(() => {
    if (effortKey)
      effortRef.current?.scrollIntoView?.({
        block: "nearest",
        behavior:
          typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "instant"
            : "smooth",
      });
  }, [effortKey]);
  // In the left column: the account it thinks with (or would take) and its use, as the plan reports it.
  const inUse = tile?.accounts.find((a) => (a.id ?? null) === (view.account ?? null)) ?? tile?.accounts[0];
  const meter = inUse?.usage ? planLine(inUse.usage, meterText) : null;
  const sub = meter?.line ? [meter.line, meter.alert].filter(Boolean).join(" · ") : null;

  return (
    <div className="mpl__body" data-empty={hand && !tile ? "" : undefined} aria-busy={busy || undefined}>
      {/* The left column (the owner's layout, 9 December 2026): the AIs as a grid of logos with "+" at its end, then
          the account it thinks with and its use, and when a change applies. The right hand with no plan of the
          person's says so in the panel, with its button there: no column. */}
      <div className="mpl__rail" hidden={Boolean(hand && !tile)}>
        <span className="mpl__label">{t("agentFront.ai")}</span>
        <div
          className="mpl__tabs"
          role="tablist"
          aria-orientation="horizontal"
          aria-label={t("brain.picker.open", { agent: agent.name })}
          onKeyDown={(e) => {
            const to =
              moveAlong(e, '[role="tab"]', ["ArrowLeft", "ArrowRight"]) ??
              moveAlong(e, '[role="tab"]', ["ArrowUp", "ArrowDown"]);
            if (to?.dataset.key) {
              setTileKey(to.dataset.key);
              setQ("");
            }
          }}
        >
          {tiles.map((x) => {
            const of = x.key === tile?.key ? inUse : x.accounts[0];
            const line = of?.usage ? planLine(of.usage, meterText) : null;
            const used = line?.top?.used;
            return (
              <button
                key={x.key}
                type="button"
                role="tab"
                data-key={x.key}
                className="mpl__tab"
                aria-selected={x.key === tile?.key}
                tabIndex={x.key === tile?.key ? 0 : -1}
                aria-label={line?.line ? `${x.name}, ${line.line}` : x.name}
                title={x.name}
                onClick={() => {
                  setTileKey(x.key);
                  setQ("");
                }}
              >
                <ProviderLogo id={x.mark} size="sm" />
                {used !== undefined && <UsageRing used={used} level={planLevel(used, line?.state === "limited")} />}
              </button>
            );
          })}
          {connect && !hand?.held && (
            <button
              type="button"
              className="mpl__tab mpl__add"
              aria-label={t("brain.picker.connect")}
              title={t("brain.picker.connect")}
              onClick={() => {
                onClose();
                connect.open(hand ? { agentId: agent.id } : { agentId: agent.id, chat: true });
              }}
            >
              <Icon name="plus" size={18} />
            </button>
          )}
        </div>
        {tile && inUse && tile.kind !== "model" && (
          <div className="mpl__account">
            <span className="mpl__label">{t("agentFront.account")}</span>
            <span className="mpl__account-name" title={inUse.label}>
              {inUse.label}
            </span>
            {sub && (
              <span className="mpl__sub" data-state={meter?.state} title={meter?.title}>
                {sub}
              </span>
            )}
          </div>
        )}
        {!hand && <small className="mpl__applies">{t("brain.picker.applies")}</small>}
      </div>
      <div
        ref={optionsRef}
        className="mpl__panel"
        role="tabpanel"
        aria-label={
          tile?.name ?? t(scope === "workspace" ? "rightHand.settings.groupWorkspace" : "rightHand.settings.mine")
        }
      >
        {hand && !tile && (
          <div className="mpl__head mpl__empty">
            <span className="mpl__sub">
              {hand.held
                ? t("agentSetup.firstRun.afterPlan")
                : scope === "workspace"
                  ? t("aiPanel.dialog.none")
                  : t("rightHand.settings.mineHelp", agentGrammar(agent.name))}
            </span>
            {connect && !hand.held && (
              <Button
                size="sm"
                variant="default"
                icon="plus"
                className="mpl__connect"
                onClick={() => {
                  onClose();
                  connect.open({ agentId: agent.id });
                }}
              >
                {t(scope === "workspace" ? "brain.picker.connect" : "rightHand.settings.connectMine")}
              </Button>
            )}
          </div>
        )}
        {tile && (
          <div className="mpl__head">
            <b className="mpl__title">
              <ProviderLogo id={tile.mark} size="xs" />
              {tile.name}
            </b>
          </div>
        )}
        {tile && (
          <>
            <Input
              className="mpl__search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("brain.picker.search")}
              aria-label={t("brain.picker.search")}
              onKeyDown={(e) => {
                if (e.key !== "ArrowDown") return;
                e.preventDefault();
                e.currentTarget.closest(".mpl__panel")?.querySelector<HTMLElement>('[role="option"]')?.focus();
              }}
            />
            <div
              className="mpl__models"
              role="listbox"
              aria-label={tile?.name ?? ""}
              onKeyDown={(e) => void moveAlong(e, '[role="option"]', ["ArrowUp", "ArrowDown"])}
            >
              {shown.map((g) => (
                // biome-ignore lint/a11y/useSemanticElements: a group of options inside the listbox, not a fieldset.
                <div key={g.key} className="mpl__group" role="group" aria-label={g.name}>
                  <div className="mpl__group-name" aria-hidden="true">
                    {g.name}
                  </div>
                  {g.rows.map((r) => {
                    const on = isChecked(g, r);
                    const row = (
                      <button
                        key={r.value}
                        type="button"
                        role="option"
                        aria-selected={on}
                        className="mpl__model"
                        data-refused={r.refused || r.disabled || undefined}
                        disabled={busy || r.disabled}
                        title={r.refused ? t("brain.picker.refused") : r.auto ? r.sub : undefined}
                        onClick={() => {
                          if (!tile || on) return;
                          setPicked({ tile: tile.key, key: `${g.key}:${r.value}` });
                          void pick(tile, g.account, r).then((ok) => {
                            if (!ok) setPicked(null);
                          });
                        }}
                      >
                        <span className="mpl__check" aria-hidden="true">
                          {on && (
                            <svg viewBox="0 0 20 20" aria-hidden="true">
                              <circle cx="10" cy="10" r="9" />
                              <path d="m6 10.2 2.7 2.7L14 7.6" />
                            </svg>
                          )}
                        </span>
                        <span className="mpl__model-name">{r.label}</span>
                      </button>
                    );
                    if (!on || !effortOn || !tile) return row;
                    // The chosen model and its effort on one plate: what the effort is of, right above it.
                    return (
                      <div key={r.value} className="mpl__chosen" ref={effortRef}>
                        {row}
                        <div className="mpl__effort">
                          <EffortSlider<EffortLevel>
                            label={t("agentPage.work.brain.effort")}
                            value={effort}
                            onValueChange={(e) => setEffort(tile, e)}
                            disabled={busy}
                            steps={effortLevelsOf(tile.kind).map((e) => ({
                              value: e,
                              label: t(`agentPage.work.brain.efforts.${e}`),
                            }))}
                            faster={t("agentPage.work.brain.effortEnds.faster")}
                            smarter={t("agentPage.work.brain.effortEnds.smarter")}
                            recommended="medium"
                            recommendedLabel={t("agentPage.work.brain.effortEnds.recommended")}
                            galaxy="max"
                            unset={t("agentPage.work.brain.efforts.none")}
                            hint={
                              <InfoHint name={t("agentPage.work.brain.effort")} align="end">
                                {t(`agentPage.work.brain.effortText.${effortTextOf(tile.kind, effort)}`)}
                              </InfoHint>
                            }
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </>
        )}
        {hand && (tile || view.brain !== "model") && (
          <div className="mpl__foot mpl__mine">
            <small className="mpl__note">
              {scope === "workspace"
                ? t("rightHand.settings.workspaceOnly")
                : t("rightHand.settings.mineOnly", agentGrammar(agent.name))}
            </small>
            {scope === "mine" && view.brain !== "model" && (
              <Button size="sm" variant="ghost" icon="undo" disabled={busy} onClick={() => void hand.toWorkspace()}>
                {t("rightHand.settings.useWorkspace")}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Keep each pick, effort change and undo bound to the scope it started in (ADR 0137 §11).
 * Only the workspace's API model is stored on the agent. "Usar a do workspace" drops a personal plan.
 */
function useHandTarget(agent: Agent, view: AgentBrain, onClose: () => void, scope: BrainScope | undefined) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const held = usePlanHold() !== null;
  const [busy, setBusy] = useState(false);
  if (!scope) return null;
  const apply: BrainTarget["apply"] = async (brain, model) => {
    if (brain) await api.agents.setBrain(org.id, agent.id, { ...brain, scope });
    if (scope === "workspace" && model !== undefined) await api.agents.update(org.id, agent.id, { model });
  };
  const refresh = () => {
    for (const key of [keys.agentBrain(org.id, agent.id), keys.agents(org.id), keys.aiStatus(org.id)])
      void qc.invalidateQueries({ queryKey: key });
  };
  const target: BrainTarget = {
    view,
    apiModel: agent.model,
    thinks: null,
    apply,
    saved: (label) => thinksWithLine(t, scope, agent.name, label),
  };
  const toWorkspace = async () => {
    const back = modelPickerUndo(
      { brain: view.brain, account: view.account, model: view.model, effort: view.effort, apiModel: agent.model },
      { brain: { brain: "model" } },
    );
    setBusy(true);
    try {
      await apply({ brain: "model" });
      onClose();
      toast.show(t("brain.picker.workspaceSaved", agentGrammar(agent.name)), "success", {
        label: t("brain.picker.undo"),
        run: () =>
          void apply(back.brain)
            .catch(() => toast.show(t("agentPage.work.failed"), "error"))
            .finally(refresh),
      });
    } catch {
      toast.show(t("agentPage.work.failed"), "error");
    } finally {
      setBusy(false);
      refresh();
    }
  };
  return { target, busy, held, toWorkspace };
}
