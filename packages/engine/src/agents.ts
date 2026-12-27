import { holdEvents, type PubSub } from "@talos/adapters";
import {
  and,
  arrayContains,
  asc,
  type Database,
  type Executor,
  eq,
  inArray,
  isNotNull,
  isNull,
  rowsOf,
  schema,
  sql,
} from "@talos/db";
import {
  AUTO_MODEL,
  customModelId,
  endpointModelId,
  isAutoModel,
  MODEL_CATALOG,
  parseCustomModel,
} from "@talos/providers";
import { geminiVoiceFor, houseVoiceFor, isLiveVoice, LIVE_VOICES, liveVoiceFor } from "@talos/providers/live-voice";
import { isIdHandle } from "@talos/ui/names";
import { initialConnectorGrants } from "./access";
import { cleanNeverAskReason, requireNeverAskReason } from "./ai-governance/never-ask";
import { type AgentAppearance, type AppearanceInput, setAgentAppearance } from "./appearance";
import { dropAgentRules } from "./approval-rules";
import {
  ACCESS_COLUMNS,
  type AgentAccessFields,
  type AgentEditors,
  type AudienceInput,
  answersOthers,
  audienceOf,
  canTalkTo,
  editsAgent,
  managesAgent,
  ownsOrManagesAgent,
  REACH_COLUMNS,
  setAgentAudience,
  setAgentEditors,
  speakerFor,
} from "./audience";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { type AutonomySettings, autonomySettings, chosenAutonomy } from "./autonomy-settings";
import { isComputerBrain } from "./brains/types";
import { BUSY_MESSAGE_MODES, type BusyMessageMode, isBusyMessageMode } from "./busy-mode";
import { caches } from "./cache";
import { newAgentCliSession } from "./cli-session/default";
import { modelInfoFor, usableCredentialRow } from "./credentials";
import { ConflictError, ForbiddenError, isUniqueViolation, NotFoundError, ValidationError } from "./errors";
import { publishAgentsChanged } from "./events";
import type { CommandApproval } from "./missions";
import { recordOperatorEvent } from "./operator-events";
import { can, getMembership, type Membership, requireActiveMembership, requirePermission } from "./organizations";
import { wakeParkedOnAiChange } from "./outage-wake";
import { isRightHand, RIGHT_HAND_EDITABLE, refuseRightHand, rightHandPermanent } from "./right-hand";
import type { RunGoal } from "./run-goal";
import { newSetup, type SetupExtras, setupOf } from "./setup-checklist";
import { APPROVALS_LEVELS, type ApprovalsLevel } from "./tools/run-policy";
import {
  CONNECTOR_ALL,
  DEFAULT_AGENT_SCOPES,
  dropForeignMailGrants,
  grantScopes,
  PERSONAL_AGENT_SCOPES,
} from "./tools/scopes";
import { orgDefaultAgentBudget, resyncBudgetCounter } from "./usage";
import { resumeBudgetWaits, wakeAgentsBrainWaits } from "./usage-pause";
import { workspaceApprovalsLevel } from "./workspace-approvals";
import { isPersonalWorkspace } from "./workspace-mode";

const { agents, connectorConnections, importItems, machines, organizationMembers, providerCredentials } = schema;

/**
 * Where an agent's `generate_image` draws (docs/adr/doug-0159-images-from-a-plan.md): the workspace's credits
 * (`wallet`, ADR doug-0011), or a ChatGPT (`codex`) or Gemini (`antigravity`) plan signed in on a connected computer.
 */
export const MEDIA_IMAGE_VIAS = ["wallet", "codex", "antigravity"] as const;
export type MediaImageVia = (typeof MEDIA_IMAGE_VIAS)[number];

export type Agent = typeof agents.$inferSelect;

export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/** Every handle an agent can't take: the other agents' (archived and deleted ones too), the ones they had, people's. */
export async function takenHandles(db: Executor, orgId: string, exceptAgentId?: string): Promise<Set<string>> {
  const [bots, people] = await Promise.all([
    db
      .select({ id: agents.id, handle: agents.handle, previous: agents.previousHandles })
      .from(agents)
      .where(eq(agents.orgId, orgId)),
    db
      .select({ handle: organizationMembers.handle })
      .from(organizationMembers)
      .where(eq(organizationMembers.orgId, orgId)),
  ]);
  return new Set([
    ...bots.flatMap((b) => (b.id === exceptAgentId ? [] : [b.handle, ...b.previous])),
    ...people.flatMap((p) => (p.handle ? [p.handle] : [])),
  ]);
}

/** `base` with the first free number after a dash (`scout` → `scout-2`) in 32 characters, as the apps suggest. */
export function freeHandle(base: string, taken: Set<string>) {
  for (let n = 2; ; n++) {
    const handle = `${base.slice(0, 31 - String(n).length).replace(/[-_]+$/, "")}-${n}`;
    if (!taken.has(handle)) return handle;
  }
}

/** "@ada is taken", with the first free one (`ada-2`) for the apps to offer. */
const handleTaken = (handle: string, taken: Set<string>) => {
  const suggestion = freeHandle(handle, taken);
  return new ConflictError(`@${handle} is already taken. How about @${suggestion}?`, "agent.handle_taken", {
    handle,
    suggestion,
  });
};

export interface AgentInput {
  name: string;
  handle: string;
  role?: string;
  instructions?: string;
  /** Opt out of workspace-wide common instructions (`organization_settings.common_instructions`). */
  skipCommonInstructions?: boolean;
  model?: string;
  credentialId?: string | null;
  ownerUserId?: string | null;
  monthlyBudgetNanoUsd?: number | null;
  /** It may follow a light reply with a sticker or a GIF (ADR 0091), as often as the workspace allows. */
  mediaReplies?: boolean;
  /** Credits its `generate_image`/`generate_video` may spend a month (ADR doug-0011); 0: it can't generate. */
  mediaMonthlyCredits?: number;
  /** A generation priced above this many credits waits for a person's approval (ADR doug-0011); null: never asks. */
  mediaAskAbove?: number | null;
  /** Where its `generate_image` draws (docs/adr/doug-0159-images-from-a-plan.md): one of `MEDIA_IMAGE_VIAS`. */
  mediaImageVia?: MediaImageVia;
  /** Its voice on calls and when it tells a message (ADR doug-0006): one of `LIVE_VOICES`; null: picked from its id. */
  voice?: string | null;
  /** Its autonomy brakes (ADR 0131), stored as `autonomySettings` reads them. */
  autonomyBrakes?: Partial<AutonomySettings>;
  /** How much it asks before acting (ADR 0173): its own choice; null follows the workspace's. */
  approvalsLevel?: ApprovalsLevel | null;
  /**
   * Why it may act without asking: required to set `approvalsLevel` "never" when none is stored
   * (docs/adr/doug-0152-auditable-ai-governance.md, part 2). Kept when the level changes.
   */
  neverAskReason?: string | null;
  /** How messages arriving mid-turn are handled (docs/adr/doug-0091-steer-like-lab.md); null follows the workspace's. */
  busyMessageMode?: BusyMessageMode | null;
  /** What it is for and when its work is done (docs/adr/doug-0162-agent-goal.md), from the card that proposed it. */
  goal?: RunGoal | null;
}

/**
 * Endpoints have no catalog tiers: connecting their key on Automatic pins one of their own models (ADR 0146). A model
 * named as the endpoint lists it (`llama-4`, not `custom:<key>:llama-4`) becomes its full id, as the picker sends it.
 */
async function endpointModel<T extends Partial<AgentInput>>(db: Database, orgId: string, input: T): Promise<T> {
  if (!input.model || !input.credentialId || parseCustomModel(input.model)) return input;
  const credential = await usableCredentialRow(db, orgId, input.credentialId);
  if (credential?.provider !== "custom") return input;
  const models = credential.options?.endpoint?.models ?? [];
  if (!isAutoModel(input.model)) {
    const listed = models.some((m) => m.id === input.model);
    return listed ? { ...input, model: customModelId(credential.id, input.model) } : input;
  }
  const model = endpointModelId(credential.id, models);
  if (!model) throw new ValidationError("An endpoint needs at least one model");
  return { ...input, model };
}

/** Why a model an endpoint's key can't run was refused: the models it lists, by the ids it takes. */
async function endpointModelError(db: Database, orgId: string, model: string, credentialId: string | null | undefined) {
  if (!credentialId) return null;
  const credential = await usableCredentialRow(db, orgId, credentialId);
  if (credential?.provider !== "custom") return null;
  const listed = (credential.options?.endpoint?.models ?? []).map((m) => m.id);
  return new ValidationError(
    listed.length > 0
      ? `The endpoint ${credential.label} has no model ${model}. Its models: ${listed.join(", ")} (or their full id, ${customModelId(credential.id, listed[0] ?? "")})`
      : `The endpoint ${credential.label} lists no models yet`,
  );
}

/** An agent's fields as the API takes them: its handle, model, key (of the model's provider), budget and owner. */
export async function validateAgentFields(db: Database, orgId: string, input: Partial<AgentInput>) {
  if (input.handle !== undefined && !HANDLE_PATTERN.test(input.handle)) {
    throw new ValidationError("handle must be 2–32 characters: lower-case letters, digits, - or _");
  }
  // An id-shaped handle is how mentions written before migration 0132 still name an imported agent (`currentHandles`).
  if (input.handle !== undefined && isIdHandle(input.handle)) {
    throw new ValidationError("handle can't look like an id. Pick one from the agent's name");
  }
  // "auto": each run picks the model from the line of the agent's key (any provider).
  const model = input.model && !isAutoModel(input.model) ? await modelInfoFor(db, input.model, orgId) : undefined;
  if (input.model !== undefined && !isAutoModel(input.model) && !model) {
    const onEndpoint = await endpointModelError(db, orgId, input.model, input.credentialId);
    if (onEndpoint) throw onEndpoint;
    throw new ValidationError(
      `model must be ${AUTO_MODEL}, one of: ${Object.keys(MODEL_CATALOG).join(", ")}, or one OpenRouter lists`,
    );
  }
  if (input.monthlyBudgetNanoUsd != null && input.monthlyBudgetNanoUsd < 0) {
    throw new ValidationError("budget can't be negative");
  }
  if (input.voice != null && !isLiveVoice(input.voice)) {
    throw new ValidationError(`voice must be one of: ${LIVE_VOICES.join(", ")}`);
  }
  if (input.approvalsLevel != null && !APPROVALS_LEVELS.includes(input.approvalsLevel)) {
    throw new ValidationError(`approvalsLevel must be one of: ${APPROVALS_LEVELS.join(", ")}`);
  }
  if (input.busyMessageMode != null && !isBusyMessageMode(input.busyMessageMode)) {
    throw new ValidationError(`busyMessageMode must be one of: ${BUSY_MESSAGE_MODES.join(", ")}`);
  }
  if (
    input.mediaMonthlyCredits !== undefined &&
    !(
      Number.isInteger(input.mediaMonthlyCredits) &&
      input.mediaMonthlyCredits >= 0 &&
      input.mediaMonthlyCredits <= 10_000_000
    )
  ) {
    throw new ValidationError("mediaMonthlyCredits must be a whole number from 0");
  }
  if (input.mediaImageVia !== undefined && !MEDIA_IMAGE_VIAS.includes(input.mediaImageVia)) {
    throw new ValidationError(`mediaImageVia must be one of ${MEDIA_IMAGE_VIAS.join(", ")}`);
  }
  if (
    input.mediaAskAbove != null &&
    !(Number.isInteger(input.mediaAskAbove) && input.mediaAskAbove >= 0 && input.mediaAskAbove <= 10_000_000)
  ) {
    throw new ValidationError("mediaAskAbove must be a whole number from 0, or null");
  }
  if (input.credentialId) {
    const [cred] = await db
      .select({ id: providerCredentials.id, provider: providerCredentials.provider })
      .from(providerCredentials)
      .where(
        and(
          eq(providerCredentials.id, input.credentialId),
          eq(providerCredentials.orgId, orgId),
          isNull(providerCredentials.revokedAt),
        ),
      );
    if (!cred) throw new ValidationError("credentialId does not belong to this organization");
    const pinned = input.model ? parseCustomModel(input.model)?.credentialId : undefined;
    if (pinned && pinned !== cred.id) throw new ValidationError("An endpoint's model runs only on its own endpoint");
    if (model && model.provider !== cred.provider) {
      throw new ValidationError(
        `The model ${input.model} is from ${model.provider}, but this key is from ${cred.provider}`,
      );
    }
  }
  if (input.ownerUserId && !(await getMembership(db, input.ownerUserId, orgId))) {
    throw new ValidationError("ownerUserId must be a member of this organization");
  }
}

/** What a person's new agent thinks with when nobody picks a model: "Automático". */
export const NEW_AGENT_DEFAULTS = { model: AUTO_MODEL } as const;

/**
 * An agent's "Quem pensa" and its Autonomia as new agents take them (ADR 0094). Who it answers stays out: a new agent
 * on a plan answers only its owner (ADR 0059 §5).
 */
export function setupOfAgent(a: Agent): schema.AgentSetup {
  const autonomy = a.missionCommandApproval;
  if (!isComputerBrain(a.brain)) {
    return { brain: "model", model: a.model, key: a.credentialId, contextTokens: a.contextTokens, autonomy };
  }
  return {
    brain: a.brain,
    model: a.brainModel,
    machineId: a.machineId,
    account: a.brainAccountId,
    effort: a.brainEffort,
    contextTokens: a.contextTokens,
    autonomy,
  };
}

/** The workspace's shared computer (managed, else the server's own) once it has connected (ADR 0056 §10), else null. */
export async function workspaceHomeId(db: Executor, orgId: string): Promise<string | null> {
  const [home] = await db
    .select({ id: machines.id })
    .from(machines)
    .where(
      and(
        eq(machines.orgId, orgId),
        inArray(machines.kind, ["managed", "host"]),
        isNotNull(machines.tokenHash),
        isNull(machines.dedicatedAgentId),
        isNull(machines.deletedAt),
      ),
    )
    .orderBy(sql`${machines.kind} = 'managed' desc`, asc(machines.createdAt))
    .limit(1);
  return home?.id ?? null;
}

/**
 * The computer the right hand's seats live on. In Kiri provisioning that is its own dedicated computer once connected;
 * in a workspace with a shared managed or host computer it is that computer, as before ADR 0279.
 */
export async function rightHandHomeId(db: Executor, orgId: string): Promise<string | null> {
  const [own] = await db
    .select({ id: machines.id })
    .from(agents)
    .innerJoin(
      machines,
      and(
        eq(machines.orgId, agents.orgId),
        eq(machines.id, agents.machineId),
        isNotNull(machines.tokenHash),
        isNull(machines.deletedAt),
      ),
    )
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.builtin, "right_hand"),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
      ),
    )
    .limit(1);
  return own?.id ?? workspaceHomeId(db, orgId);
}

/**
 * What the workspace's new agents start with from now on: the "Quem pensa" someone just saved or used on others.
 * Only whoever creates agents sets it (they start from it), and one on the API only an admin: only admins change an
 * agent's API model and key.
 */
export async function rememberAgentSetup(db: Executor, membership: Membership, setup: schema.AgentSetup) {
  if (!can(membership, "create_agents") || (setup.brain === "model" && !can(membership, "manage_agents"))) return;
  await db
    .insert(schema.organizationSettings)
    .values({ orgId: membership.orgId, agentSetup: setup })
    .onConflictDoUpdate({
      target: schema.organizationSettings.orgId,
      set: { agentSetup: setup, updatedAt: new Date() },
    });
}

/**
 * Whether people may create agents on this server (`ALLOW_AGENT_CREATION`, set at boot like the CLI-session
 * default). Off: only each workspace's built-in right hand stays active. `createAgent` is the one door every
 * creation walks through (the apps, proposals, imports); the right hand is made elsewhere (`ensureRightHand`)
 * and never passes here, so refusing here refuses everyone, owners included.
 */
let agentCreationAllowed = true;

export function setAgentCreationAllowed(allowed: boolean) {
  agentCreationAllowed = allowed;
}

export const agentCreationIsAllowed = () => agentCreationAllowed;

const refuseAgentCreation = () => {
  if (!agentCreationAllowed)
    throw new ForbiddenError("Agent creation is disabled on this server: only the right hand stays active", "agent.creation_disabled");
};

/**
 * With creation off, the other half of "only the right hand stays active": at boot, every active agent that
 * isn't a workspace's right hand is archived (never deleted; turning creation back on and unarchiving brings
 * it back). Returns how many were archived.
 */
export async function archiveAgentsButRightHands(db: Database): Promise<number> {
  const rows = await db
    .update(agents)
    .set({ archivedAt: new Date(), updatedAt: new Date() })
    .where(and(isNull(agents.archivedAt), isNull(agents.deletedAt), isNull(agents.builtin)))
    .returning({ id: agents.id });
  return rows.length;
}

export async function createAgent(
  db: Database,
  actorId: string,
  orgId: string,
  input: AgentInput & {
    autonomy?: CommandApproval;
    audienceMode?: Agent["audienceMode"];
    /**
     * Who talks to it, who edits it besides its owner and its look, from the start (ADR 0085 addendum of 2026-11-17):
     * whoever may create it sets them, as its owner and its Autonomia below.
     */
    audience?: AudienceInput;
    editors?: AgentEditors;
    appearance?: AppearanceInput;
    /**
     * The ready-made role it starts from, for its setup checklist's suggestions (ADR 0155 §2); null: none. From its
     * card (ADR 0164): how it introduced itself, the personal starter it began as and the apps it was made to use.
     */
    setup?: { role: string | null } & SetupExtras;
    /** The connection levels chosen by the creator. When supplied, they replace the automatic connector grants. */
    connectorLevels?: Record<string, "none" | "read" | "write">;
  },
  defaults: { model: string },
  /** `via`: the agent whose card it was created from (the audit's "via"). */
  options: { remember?: boolean; via?: string; pubsub?: PubSub } = {},
): Promise<Agent> {
  refuseAgentCreation();
  const membership = await requirePermission(db, actorId, orgId, "create_agents");
  const { autonomy, audienceMode, audience, editors, appearance, setup, connectorLevels, approvalsLevel, ...given } =
    input;
  const reason = cleanNeverAskReason(given.neverAskReason);
  const fields = reason === undefined ? given : { ...given, neverAskReason: reason };
  // `create_agents` makes the creator's own agent (ADR 0085 §5): another owner, or none, is for who edits any agent.
  // So whoever gets this far may also set its Autonomia (ADR 0094): an admin or the new agent's owner.
  if (input.ownerUserId !== undefined && input.ownerUserId !== actorId && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only an admin can create an agent for someone else or with no owner");
  }
  if (connectorLevels && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only who manages agents can set connection levels at creation");
  }
  // How much it asks (ADR 0173) is for who edits any agent, at its creation too.
  if (input.approvalsLevel != null && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only who manages agents can set how much an agent asks");
  }
  // Busy-message mode override (docs/adr/doug-0091-steer-like-lab.md) follows the same permission.
  if (input.busyMessageMode != null && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only who manages agents can set an agent's busy-message mode");
  }
  // So are its brakes (ADR 0131), stored normalized as on an edit.
  if (input.autonomyBrakes !== undefined && !can(membership, "manage_agents")) {
    throw new ForbiddenError("Only who manages agents can set an agent's brakes");
  }
  // What one agent may spend beyond the workspace's default is for who edits any agent: a member's new agent takes
  // at most the default.
  if (
    input.monthlyBudgetNanoUsd != null &&
    !can(membership, "manage_agents") &&
    input.monthlyBudgetNanoUsd > (await orgDefaultAgentBudget(db, orgId))
  ) {
    throw new ForbiddenError("Only an admin can give an agent more than the workspace's default budget");
  }
  // "Nunca perguntar" says why (docs/adr/doug-0152-auditable-ai-governance.md, part 2).
  if (approvalsLevel === "never") requireNeverAskReason(reason, null);
  const values = await endpointModel(db, orgId, {
    ...fields,
    handle: fields.handle.toLowerCase(),
    model: fields.model ?? defaults.model,
    ...(fields.autonomyBrakes !== undefined ? { autonomyBrakes: chosenAutonomy(fields.autonomyBrakes) } : {}),
  });
  await validateAgentFields(db, orgId, values);
  const ownerUserId = input.ownerUserId === undefined ? actorId : input.ownerUserId;
  // A personal workspace's new agent answers only its owner until someone says otherwise (ADR 0159): who joins later
  // (family) isn't answered, nor shown its details, by every agent made while the person was alone. Only a default:
  // an audience given wins (the apps send theirs), agents already there keep theirs, and the right hand, made
  // elsewhere, answers everyone. With no owner nobody would be answered: everyone, as in a team's.
  const personal = await isPersonalWorkspace(db, orgId);
  const mode = audienceMode ?? (ownerUserId && personal ? ("owner" as const) : undefined);
  // Another agent's old handle still names that agent.
  const [held] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), arrayContains(agents.previousHandles, [values.handle])));
  if (held) throw handleTaken(values.handle, await takenHandles(db, orgId));
  // An agent born on "Automático" is automatic on every brain: switched to Claude Code or Codex later, it
  // starts with the model and effort picked per run (written here, so agents made before Automático keep theirs).
  const brainAuto = isAutoModel(values.model) ? { brainModel: AUTO_MODEL, brainEffort: AUTO_MODEL } : {};
  // One still being prepared gives itself to the agents with none when it is ready.
  const home = await workspaceHomeId(db, orgId);
  // A personal workspace's agent starts with broad access (ADR 0159 §3a): every app connected there and its
  // calendar. Only from someone who may give access, so a family member's own agent starts as a team's does.
  // Sensitive tools still ask a person on every call; mail, databases and the computer keep their own switches.
  const broad = personal && can(membership, "manage_agents");
  let agent: Agent;
  try {
    // One transaction: a value refused on the way (a role of its audience that isn't the workspace's) makes no agent.
    agent = await db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      const [row] = await tx
        .insert(agents)
        .values({
          ...values,
          ...brainAuto,
          ...(await approvalsLevelFields(tx, orgId, approvalsLevel)),
          // A CLI session from the start, where the server and the workspace say so (docs/adr/doug-0068 addendum).
          ...((await newAgentCliSession(tx, orgId)) ? { cliSession: true } : {}),
          machineId: home,
          orgId,
          ownerUserId,
          // Every new agent starts with its setup checklist, whichever way it was made (ADR 0155 §2).
          setup: newSetup(setup?.role, setup),
          ...(autonomy ? { missionCommandApproval: autonomy } : {}),
          ...(mode ? { audienceMode: mode } : {}),
          // The moment of this insert, not its transaction's start (`now()`): agents made together (a template team)
          // keep the order they were made in, which the agents' list and every screen after it follow.
          createdAt: sql`clock_timestamp()`,
        })
        .returning();
      if (!row) throw new Error("agent insert returned nothing");
      await recordAudit(tx, {
        orgId,
        ...actingFor(actorId),
        action: "agent.created",
        target: { type: "agent", id: row.id },
        details: {
          name: row.name,
          handle: row.handle,
          model: row.model,
          ...(autonomy ? { autonomy } : {}),
          ...(broad ? { access: "broad" } : {}),
          ...(options.via ? { via: options.via } : {}),
        },
      });
      // Who talks to it, who edits it and its look are its creator's to set, by the checks above (ADR 0085 addendum of
      // 2026-11-17): none asks again whether they reach it, since an audience that leaves them out would refuse the rest.
      let made = row;
      if (audience) made = await setAgentAudience(tx, actorId, orgId, made.id, audience, undefined, { checked: true });
      if (editors) made = await setAgentEditors(tx, actorId, orgId, made.id, editors, { checked: true });
      if (appearance) made = await setAgentAppearance(tx, actorId, orgId, made.id, appearance, { checked: true });
      // Every agent may read context, keep its own notes and use its computer; everything else is granted explicitly.
      await grantScopes(
        tx,
        orgId,
        made.id,
        DEFAULT_AGENT_SCOPES.map((scope) => ({ connectionId: null, scope })),
      );
      if (broad) {
        const apps = connectorLevels
          ? []
          : await tx
              .select({ id: connectorConnections.id })
              .from(connectorConnections)
              .where(
                and(
                  eq(connectorConnections.orgId, orgId),
                  isNull(connectorConnections.revokedAt),
                  isNull(connectorConnections.ownerUserId),
                ),
              );
        await grantScopes(
          tx,
          orgId,
          made.id,
          [
            ...PERSONAL_AGENT_SCOPES.map((scope) => ({ connectionId: null, scope })),
            ...apps.map((c) => ({ connectionId: c.id, scope: CONNECTOR_ALL })),
          ],
          actorId,
        );
      }
      // Its owner's personal connections go on for it, as for their other agents (ADR 0099 addendum).
      if (made.ownerUserId && !connectorLevels) {
        const own = await tx
          .select({ id: connectorConnections.id })
          .from(connectorConnections)
          .where(
            and(
              eq(connectorConnections.orgId, orgId),
              isNull(connectorConnections.revokedAt),
              eq(connectorConnections.ownerUserId, made.ownerUserId),
            ),
          );
        if (own.length > 0)
          await grantScopes(
            tx,
            orgId,
            made.id,
            own.map((c) => ({ connectionId: c.id, scope: CONNECTOR_ALL })),
            made.ownerUserId,
          );
      }
      if (connectorLevels) {
        const grants = await initialConnectorGrants(tx, orgId, actorId, connectorLevels);
        if (grants.length) await grantScopes(tx, orgId, made.id, grants, actorId);
      }
      // Skills the org marked "default for new agents".
      const defaults = await tx
        .select({ id: schema.skills.id })
        .from(schema.skills)
        .where(
          and(
            eq(schema.skills.orgId, orgId),
            eq(schema.skills.defaultForNewAgents, true),
            isNull(schema.skills.deletedAt),
          ),
        );
      if (defaults.length > 0) {
        await tx
          .insert(schema.agentSkills)
          .values(defaults.map((s) => ({ orgId, agentId: made.id, skillId: s.id, enabled: true })))
          .onConflictDoNothing();
      }
      // Every agent has a budget (its own or the org's default): the month's counter exists
      // from the start, so the first call reserves in one statement.
      await resyncBudgetCounter(tx, orgId, made.id);
      await recordOperatorEvent(tx, { type: "agent.created", orgId, userId: actorId, data: { agentId: made.id } });
      // A model or key the creator picked is their latest choice; "Automático" with the default key is no choice.
      if (options.remember && (!isAutoModel(made.model) || made.credentialId)) {
        await rememberAgentSetup(tx, membership, setupOfAgent(made));
      }
      return made;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw handleTaken(values.handle, await takenHandles(db, orgId));
    throw error;
  }
  caches.agents.delete(`${orgId}:team`);
  await publishAgentsChanged(options.pubsub, orgId);
  return agent;
}

/** Whose plan the agent's computer brain thinks with: its account's owner, else whoever connected its computer. */
async function planOwner(
  db: Database,
  agent: Pick<Agent, "orgId" | "machineId" | "brainAccountId">,
): Promise<string | null> {
  if (!agent.machineId) return null;
  const { machineAccounts, machines } = schema;
  const [row] = agent.brainAccountId
    ? await db
        .select({ owner: machineAccounts.createdBy })
        .from(machineAccounts)
        .where(and(eq(machineAccounts.orgId, agent.orgId), eq(machineAccounts.id, agent.brainAccountId)))
    : await db
        .select({ owner: machines.pairedByUserId })
        .from(machines)
        .where(and(eq(machines.orgId, agent.orgId), eq(machines.id, agent.machineId)));
  return row?.owner ?? null;
}

/**
 * An agent's new owner decides its approvals (those waiting or approved ahead move to them, inbox included), and one
 * who couldn't talk to it before takes it out of the mailboxes other people gave it (`dropForeignMailGrants`).
 */
export async function handOver(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  before: Pick<Agent, "id" | "orgId"> & AgentAccessFields,
  ownerUserId: string | null,
) {
  // Loaded here: approvals build on this module.
  const { repointApprovals } = await import("./approvals");
  const newcomer = ownerUserId && !canTalkTo(before, ownerUserId, await speakerFor(deps.db, before.orgId, ownerUserId));
  if (newcomer) await dropForeignMailGrants(deps.db, before.orgId, before.id, ownerUserId, actorId);
  await repointApprovals(deps, before.orgId, [before.id], ownerUserId);
}

/** The right hand's instructions, role, owner and the rest are the product's (ADR 0137): only `RIGHT_HAND_EDITABLE` changes. */
function refuseRightHandFields(agent: Pick<Agent, "builtin">, patch: Partial<AgentInput>) {
  const fixed = Object.keys(patch).filter(
    (k) => patch[k as keyof AgentInput] !== undefined && !RIGHT_HAND_EDITABLE.has(k),
  );
  if (fixed.length > 0 && isRightHand(agent)) throw rightHandPermanent(`changed this way (${fixed.join(", ")})`);
}

/** What an agent's owner may change besides who manages it: its API model, among the keys the workspace connected. */
const OWNER_MODEL_FIELDS: ReadonlySet<string> = new Set(["model", "credentialId"]);

/** What whoever edits an agent changes (`editsAgent`, ADR 0085 addendum of 2026-11-17): how it works, not its reach. */
const EDITOR_FIELDS: ReadonlySet<string> = new Set(["instructions", "role", "skipCommonInstructions"]);

/**
 * Who may make this change of an agent's fields: who manages it anything (`managesAgent`); who edits it its
 * instructions and role (`EDITOR_FIELDS`); its owner also its API model and which of the workspace's keys it uses
 * (`OWNER_MODEL_FIELDS`), as they choose its plan's model. Connecting keys, budgets and what it may use stay who
 * manages it, and so does a change of nothing.
 */
function mayUpdateFields(a: AgentAccessFields, userId: string, membership: Membership, patch: Partial<AgentInput>) {
  if (managesAgent(a, userId, membership)) return true;
  const fields = Object.keys(patch).filter((k) => patch[k as keyof AgentInput] !== undefined);
  const allowed = (k: string) =>
    (EDITOR_FIELDS.has(k) && editsAgent(a, userId, membership)) ||
    (OWNER_MODEL_FIELDS.has(k) && a.ownerUserId === userId);
  return fields.length > 0 && fields.every(allowed);
}

/** What `updateAgent` reads of the agent, once, for permission checks, handover, and no-op detection (doug-0093). */
async function agentToUpdate(db: Executor, orgId: string, agentId: string): Promise<Agent> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!row) throw new NotFoundError("Agent not found");
  return row;
}

/** An agent's stored level: its own choice, or the workspace's (null or none given) while it follows it. */
async function approvalsLevelFields(db: Executor, orgId: string, level: ApprovalsLevel | null | undefined) {
  return level == null
    ? { approvalsLevel: await workspaceApprovalsLevel(db, orgId), approvalsLevelOwn: false }
    : { approvalsLevel: level, approvalsLevelOwn: true };
}

/** Result of a profile save: `changed` = persisted anything; `machineRelevant` = runner needs a refresh (doug-0093). */
export interface AgentSaveResult {
  changed: boolean;
  machineRelevant: boolean;
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/** Pure field comparison for agent saves (primitives, arrays, JSONB objects like `autonomyBrakes`). */
export function sameAgentValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  return stableJson(a) === stableJson(b);
}

export async function updateAgent(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  patch: Partial<AgentInput>,
  /** `checked`: the caller already decided who may (`mayUpdateFields`), against the agent as it was (`editAgent`). */
  options: {
    remember?: boolean;
    pubsub?: PubSub;
    checked?: boolean;
    onResult?: (result: AgentSaveResult) => void;
  } = {},
): Promise<Agent> {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const current = await agentToUpdate(db, orgId, agentId);
  if (!options.checked && !mayUpdateFields(current, actorId, membership, patch)) throw new ForbiddenError();
  refuseRightHandFields(current, patch);
  // A model named as its endpoint lists it, on the agent's endpoint key (or the one sent with it): its full id. A known
  // model sent alone is a catalog or OpenRouter pick (the picker sends endpoint models by their full id), even when the
  // endpoint lists the same id, so it moves keys below instead.
  if (patch.model && !isAutoModel(patch.model) && !parseCustomModel(patch.model)) {
    const sentKey = patch.credentialId !== undefined;
    if (sentKey || !(await modelInfoFor(db, patch.model, orgId))) {
      const credentialId = sentKey ? patch.credentialId : current.credentialId;
      const qualified = await endpointModel(db, orgId, { model: patch.model, credentialId });
      if (qualified.model !== patch.model) patch = { ...patch, model: qualified.model };
    }
  }
  // A model of another provider than the agent's own key (the model picker sends only the model): the key would refuse
  // every turn, so the agent goes on the workspace's default key for the new provider.
  if (patch.credentialId === undefined && patch.model && !isAutoModel(patch.model) && !parseCustomModel(patch.model)) {
    if (current.credentialId) {
      const [key, model] = await Promise.all([
        usableCredentialRow(db, orgId, current.credentialId),
        modelInfoFor(db, patch.model, orgId),
      ]);
      if (key && model && key.provider !== model.provider) patch = { ...patch, credentialId: null };
    }
  }
  // The connect flow may send only the key when the agent is already on Automatic.
  if (patch.credentialId !== undefined || isAutoModel(patch.model)) {
    const selected = await endpointModel(db, orgId, {
      model: patch.model ?? current.model,
      credentialId: patch.credentialId === undefined ? current.credentialId : patch.credentialId,
    });
    if (selected.model && selected.model !== (patch.model ?? current.model))
      patch = { ...patch, model: selected.model };
  }
  const cleaned =
    patch.handle === undefined ? patch : { ...patch, handle: patch.handle.trim().replace(/^@/, "").toLowerCase() };
  // Only what people set is stored (normalized): the rest follows the defaults (`chosenAutonomy`).
  const input =
    cleaned.autonomyBrakes === undefined
      ? cleaned
      : { ...cleaned, autonomyBrakes: chosenAutonomy({ ...current.autonomyBrakes, ...cleaned.autonomyBrakes }) };
  await validateAgentFields(db, orgId, input);
  const handle = input.handle;
  const taken = handle === undefined ? null : await takenHandles(db, orgId, agentId);
  if (handle !== undefined && taken?.has(handle)) throw handleTaken(handle, taken);
  const owner = input.ownerUserId;
  const before = owner !== undefined ? current : null;
  // A plan thinks only for its owner's agents (ADR 0059 §3): a new owner who doesn't own it sends the agent back
  // to the API; one who does decides for themselves whether anyone else talks to it.
  const handover =
    before && before.ownerUserId !== owner && isComputerBrain(before.brain)
      ? owner && (await planOwner(db, before)) === owner
        ? answersOthers(audienceOf(before), owner)
          ? { audienceMode: "owner" as const }
          : {}
        : { brain: "model", brainAccountId: null }
      : {};
  // The handle it leaves joins the ones it had, so what names it there still reaches it; taking one back takes it out.
  const previous =
    handle === undefined
      ? {}
      : {
          previousHandles: sql`case when ${agents.handle} = ${handle} then ${agents.previousHandles}
            else array_append(array_remove(${agents.previousHandles}, ${handle}::text), ${agents.handle}) end`,
        };
  // A new owner always edits it: they leave its "Quem pode editar" (ADR 0085 addendum of 2026-11-17).
  const editors = owner ? { editorUserIds: sql`array_remove(${agents.editorUserIds}, ${owner}::text)` } : {};
  const { approvalsLevel, ...given } = input;
  const reason = cleanNeverAskReason(given.neverAskReason);
  const stored = reason === undefined ? given : { ...given, neverAskReason: reason };
  // "Nunca perguntar" says why when it is chosen (docs/adr/doug-0152-auditable-ai-governance.md, part 2). An agent
  // already on it (set before reasons existed, or resent by a form) isn't refused, but its reason can't be wiped.
  if (approvalsLevel === "never" && current.approvalsLevel !== "never") {
    requireNeverAskReason(reason, current.neverAskReason);
  } else if (reason === null && (approvalsLevel ?? current.approvalsLevel) === "never" && current.neverAskReason) {
    requireNeverAskReason(null, null);
  }
  const level = approvalsLevel === undefined ? {} : await approvalsLevelFields(db, orgId, approvalsLevel);
  // No-op detection (docs/adr/doug-0093-stable-cli-session.md): identical profile saves skip DB writes, audit,
  // cache invalidation and pubsub notifications so warm sessions and runners are never disturbed.
  const planned = { ...stored, ...level, ...handover } as Record<string, unknown>;
  const editorRemoval = Boolean(owner && current.editorUserIds.includes(owner));
  const anyFieldChanged =
    editorRemoval ||
    Object.entries(planned).some(([k, v]) => v !== undefined && !sameAgentValue(current[k as keyof Agent], v));
  if (!anyFieldChanged) {
    options.onResult?.({ changed: false, machineRelevant: false });
    return current;
  }
  const machineRelevant =
    (stored.name !== undefined && !sameAgentValue(current.name, stored.name)) ||
    (handle !== undefined && handle !== current.handle) ||
    // Its role draws its bot on its desktop's wallpaper and pins T3 Code on a programmer's dock (doug-0163).
    (stored.role !== undefined && !sameAgentValue(current.role, stored.role)) ||
    (owner !== undefined && owner !== current.ownerUserId);
  let agent: Agent | undefined;
  try {
    [agent] = await db
      .update(agents)
      .set({ ...stored, ...level, ...handover, ...previous, ...editors, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .returning();
  } catch (error) {
    // Taken since it was read: that read still names a free one, and a read now would fail inside a caller's
    // transaction (`editAgent`), which the violation aborted.
    if (handle !== undefined && taken && isUniqueViolation(error)) throw handleTaken(handle, taken);
    throw error;
  }
  if (!agent) throw new NotFoundError("Agent not found");
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:team`);
  if (before && before.ownerUserId !== agent.ownerUserId) {
    // What its old owner approved for good was theirs to decide: the new owner is asked again.
    await dropAgentRules(db, orgId, [agentId], { type: "person", id: actorId });
    await handOver({ db, pubsub: options.pubsub }, actorId, before, agent.ownerUserId);
  }
  if (
    (stored.name !== undefined && !sameAgentValue(current.name, stored.name)) ||
    (handle !== undefined && handle !== current.handle)
  ) {
    // What other runs read of it (who is in a channel, archived and old handles) names it as it is now.
    caches.agents.delete(`${orgId}:archived`);
    caches.agents.delete(`${orgId}:old-handles`);
    caches.channelMembers.deletePrefix(`${orgId}:`);
  }
  if (before && "brain" in handover) {
    await recordAudit(db, {
      orgId,
      ...actingFor(actorId),
      action: "agent.brain",
      target: { type: "agent", id: agentId },
      details: {
        from: { brain: before.brain, account: before.brainAccountId },
        to: { brain: "model", account: null },
        reason: "owner_changed",
      },
    });
    await wakeAgentsBrainWaits({ db, pubsub: options.pubsub }, orgId, [agentId]);
  }
  // Which fields changed, not the instructions' text (they can be long and say anything); the rest as set.
  const changed = Object.keys(input).filter((k) => input[k as keyof typeof input] !== undefined);
  if (changed.length) {
    const { instructions: _, ...shown } = input;
    await recordAudit(db, {
      orgId,
      ...actingFor(actorId),
      action: "agent.updated",
      target: { type: "agent", id: agentId },
      details: { name: agent.name, changed, ...shown },
    });
  }
  if (input.monthlyBudgetNanoUsd !== undefined) {
    await resyncBudgetCounter(db, orgId, agentId);
    // Its runs that wait for the budget look again now: one that still doesn't fit parks again quietly.
    await resumeBudgetWaits(db, orgId, agentId);
  }
  // Its API model or key is "Quem pensa" only while it thinks through the API.
  const thinking = input.model !== undefined || input.credentialId !== undefined;
  // A run waiting on the old AI's outage or spent quota tries the new one now (docs/adr/doug-0122).
  if (thinking) await wakeParkedOnAiChange(db, orgId, [agentId]);
  if (thinking && options.remember !== false && !isComputerBrain(agent.brain)) {
    await rememberAgentSetup(db, membership, setupOfAgent(agent));
  }
  await publishAgentsChanged(options.pubsub, orgId);
  options.onResult?.({ changed: true, machineRelevant });
  return agent;
}

/**
 * The gate of what only who manages the agent does (`managesAgent`): "Editar qualquer agente" where it reaches (ADR 0085
 * addendum of 2026-11-17). Archived ones too, so an archive's Undo finds it. 403 for anyone else, 404 when there is
 * none. Reads what the rule needs of it (`REACH_COLUMNS`), never its instructions.
 */
export async function requireAgentManager(db: Database, actorId: string, orgId: string, agentId: string) {
  const membership = await requirePermission(db, actorId, orgId, "manage_agents");
  const [agent] = await db
    .select({ id: agents.id, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent) throw new NotFoundError("Agent not found");
  if (!managesAgent(agent, actorId, membership)) throw new ForbiddenError();
  return { agent, membership };
}

/**
 * The gate of what who edits the agent does (`editsAgent`: its owner, who manages it, its "Quem pode editar", ADR
 * 0085 addendum of 2026-11-17). 403 for anyone else, 404 when there is none. Reads what the rule needs of it
 * (`ACCESS_COLUMNS`), never its instructions.
 */
export async function requireAgentEditor(db: Database, actorId: string, orgId: string, agentId: string) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const [agent] = await db
    .select({ id: agents.id, archivedAt: agents.archivedAt, ...ACCESS_COLUMNS })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent) throw new NotFoundError("Agent not found");
  if (!editsAgent(agent, actorId, membership)) {
    throw new ForbiddenError("Only who can edit the agent can do this");
  }
  return { agent, membership };
}

/** One change of an agent as `PATCH …/agents/{agentId}` sends it: its fields, who talks to it, who edits it, its look. */
export interface AgentEdit {
  /** `updateAgent`'s. */
  fields?: Partial<AgentInput>;
  audience?: AudienceInput;
  /** With `audience`: the mailboxes the person agreed it loses (`setAgentAudience`). */
  mailLossSeen?: readonly string[];
  editors?: AgentEditors;
  /** Its look; null: the default one. */
  appearance?: AppearanceInput | null;
}

/**
 * One change of an agent, every part decided against the agent as it was (ADR 0085 addendum of 2026-11-17): its fields
 * by `updateAgent`'s rule (`mayUpdateFields`), who talks to it, who edits it and its look by its owner or who manages
 * it (`ownsOrManagesAgent`). A part the person may not make refuses the whole change before anything is saved. The
 * parts then go in that order in one transaction without asking again, since one may take away the reach that allowed
 * the next (narrowing who talks to it, handing it to someone else); a value refused on the way saves none of them.
 * Nothing at all is a change of no fields, which only who manages it makes.
 */
export async function editAgent(
  deps: { db: Database; pubsub?: PubSub },
  actorId: string,
  orgId: string,
  agentId: string,
  edit: AgentEdit,
  options: { onResult?: (result: AgentSaveResult) => void } = {},
): Promise<Agent> {
  const { db } = deps;
  const { audience, mailLossSeen, editors, appearance } = edit;
  const theirs = audience !== undefined || editors !== undefined || appearance !== undefined;
  const fields = edit.fields ?? (theirs ? undefined : {});
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [agent] = await db
    .select({ archivedAt: agents.archivedAt, ...ACCESS_COLUMNS })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent) throw new NotFoundError("Agent not found");
  if (fields && !mayUpdateFields(agent, actorId, membership, fields)) throw new ForbiddenError();
  // Who talks to an archived agent, who edits it and its look stay as they were (`setAgentAudience`).
  if (theirs && agent.archivedAt) throw new NotFoundError("Agent not found");
  if ((audience || editors) && !ownsOrManagesAgent(agent, actorId, membership))
    throw new ForbiddenError("Only the agent's owner or an admin can change who talks to it");
  if (appearance !== undefined && !ownsOrManagesAgent(agent, actorId, membership))
    throw new ForbiddenError("Only the agent's owner or an admin can change its look");
  const events = holdEvents(deps.pubsub);
  const checked = true;
  let fieldsChanged = false;
  let fieldsMachineRelevant = false;
  let audienceDidChange = false;
  let editorsDidChange = false;
  let appearanceDidChange = false;
  let saved: Agent | undefined;
  try {
    saved = await db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      let row: Agent | undefined;
      if (fields)
        row = await updateAgent(tx, actorId, orgId, agentId, fields, {
          pubsub: events.pubsub,
          checked,
          onResult: (r) => {
            fieldsChanged = r.changed;
            fieldsMachineRelevant = r.machineRelevant;
          },
        });
      if (audience)
        row = await setAgentAudience(tx, actorId, orgId, agentId, audience, mailLossSeen, {
          checked,
          onResult: (r) => {
            audienceDidChange = r.changed;
          },
        });
      if (editors)
        row = await setAgentEditors(tx, actorId, orgId, agentId, editors, {
          checked,
          onResult: (r) => {
            editorsDidChange = r.changed;
          },
        });
      if (appearance !== undefined)
        row = await setAgentAppearance(tx, actorId, orgId, agentId, appearance, {
          pubsub: events.pubsub,
          checked,
          onResult: (r) => {
            appearanceDidChange = r.changed;
          },
        });
      return row;
    });
  } finally {
    // Again once it settles: a read while it ran may have kept the agent as it was, or as it was about to be.
    if (fieldsChanged || audienceDidChange || editorsDidChange || appearanceDidChange) {
      forgetAgentCaches(orgId, agentId);
    }
  }
  if (!saved) throw new NotFoundError("Agent not found");
  const anyChanged = fieldsChanged || audienceDidChange || editorsDidChange || appearanceDidChange;
  const machineRelevant = fieldsMachineRelevant || appearanceDidChange;
  if (audienceDidChange || editorsDidChange) await publishAgentsChanged(events.pubsub, orgId);
  if (anyChanged) await events.flush();
  options.onResult?.({ changed: anyChanged, machineRelevant });
  return saved;
}

/** What this process keeps of an agent and of what names it: the agent, the team, the archived, old handles, channels. */
function forgetAgentCaches(orgId: string, agentId: string) {
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:team`);
  caches.agents.delete(`${orgId}:archived`);
  caches.agents.delete(`${orgId}:old-handles`);
  caches.channelMembers.deletePrefix(`${orgId}:`);
}

export async function archiveAgent(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  pubsub?: PubSub,
  /** The caller already checked who may (the right hand's Desfazer, ADR 0139: the person it created it for). */
  checked = false,
) {
  if (!checked) await requireAgentManager(db, actorId, orgId, agentId);
  await refuseRightHand(db, orgId, agentId, "archived");
  const [gone] = await db
    .update(agents)
    .set({ archivedAt: new Date() })
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt)))
    .returning({ name: agents.name, handle: agents.handle });
  if (gone) {
    await recordAudit(db, {
      orgId,
      ...actingFor(actorId),
      action: "agent.archived",
      target: { type: "agent", id: agentId },
      details: { name: gone.name, handle: gone.handle },
    });
    // What waits on its plan or budget won't run: its notes say so now. Loaded here: the usage pause loads agents.
    const { stopAgentUsageWaits } = await import("./usage-pause");
    await stopAgentUsageWaits({ db, pubsub }, orgId, agentId).catch(() => null);
    // It leaves every task it was on (ADR 0188): an archived agent answers no task's conversation and starts no work.
    const { unassignGone } = await import("./issues");
    await unassignGone({ db, pubsub }, orgId, { type: "agent", id: agentId }).catch(() => null);
    // Fail-closed: channels designating this agent as browser or lead demote atomically (doug-0097 §2, §4).
    const { demoteChannelAgentPolicies } = await import("./channel-policies");
    await demoteChannelAgentPolicies(db, orgId, agentId).catch(() => null);
  }
  // Its channel memberships stay: what runs read of a channel's members leaves it out from now on.
  forgetAgentCaches(orgId, agentId);
  if (gone) await publishAgentsChanged(pubsub, orgId);
}

/**
 * Brings an archived agent back (an archive's Undo, ADR 0137): its handle was kept for it all along (`takenHandles`
 * holds archived agents'), so nothing else took it meanwhile. Not a deleted one.
 */
export async function unarchiveAgent(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  options: { pubsub?: PubSub } = {},
) {
  await requireAgentManager(db, actorId, orgId, agentId);
  // Bringing an archived agent back is creating one, for a server that allows only its right hands.
  if (!agentCreationAllowed) {
    const [row] = await db
      .select({ builtin: agents.builtin })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
    if (row && row.builtin !== "right_hand") refuseAgentCreation();
  }
  const [back] = await db
    .update(agents)
    .set({ archivedAt: null, updatedAt: new Date() })
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)))
    .returning({ name: agents.name, handle: agents.handle });
  if (!back) throw new NotFoundError("Agent not found");
  await recordAudit(db, {
    orgId,
    ...actingFor(actorId),
    action: "agent.unarchived",
    target: { type: "agent", id: agentId },
    details: { name: back.name, handle: back.handle },
  });
  forgetAgentCaches(orgId, agentId);
  await publishAgentsChanged(options.pubsub, orgId);
}

export async function listAgents(db: Database, actorId: string, orgId: string): Promise<Agent[]> {
  await requirePermission(db, actorId, orgId, "read");
  // As they were made. A team made before each insert had its own time shares one: by name among them.
  return db
    .select()
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt)))
    .orderBy(asc(agents.createdAt), asc(agents.name));
}

/** An agent, archived or not; null for a deleted one (its tombstone only names what it left, `listFormerAgents`). */
export async function getAgent(db: Database, orgId: string, agentId: string): Promise<Agent | null> {
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  return agent ?? null;
}

/**
 * Agents no longer in the team (archived or deleted) as what they left behind shows them: name, role and look,
 * so their old messages, threads and reports still say who wrote them. Never offered anywhere an agent is picked.
 * An archived one says whether the viewer manages it (`canManage`: `managesAgent`, ADR 0085 addendum of 2026-11-17), so
 * brings it back or deletes it for good (`requireAgentManager`); a deleted one has nobody to manage it any more.
 */
export async function listFormerAgents(db: Database, actorId: string, orgId: string) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const rows = await db
    .select({
      id: agents.id,
      name: agents.name,
      role: agents.role,
      appearance: agents.appearance,
      photo: agents.photo,
      deletedAt: agents.deletedAt,
      ...REACH_COLUMNS,
    })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNotNull(agents.archivedAt)))
    .orderBy(asc(agents.createdAt));
  return rows.map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    appearance: (a.appearance ?? null) as AgentAppearance | null,
    photo: a.photo ?? null,
    deleted: a.deletedAt !== null,
    ...(a.deletedAt === null ? { canManage: managesAgent(a, actorId, membership) } : {}),
  }));
}

/** A deleted agent's handle: longer than `HANDLE_PATTERN` allows, so nobody's and never mentioned. */
export const deletedHandle = (agentId: string) => `deleted-${agentId}`;

/** Public view of an agent (no credential id, which is admin-only detail). */
export const agentView = (a: Agent) => ({
  id: a.id,
  name: a.name,
  handle: a.handle,
  role: a.role,
  instructions: a.instructions,
  skipCommonInstructions: a.skipCommonInstructions,
  /** It runs with a Doug template, whose text only the server reads (docs/adr/doug-0063-protected-house-material.md). */
  houseInstructions: a.houseTemplate !== null,
  model: a.model,
  ownerUserId: a.ownerUserId,
  hasCredential: a.credentialId !== null,
  monthlyBudgetNanoUsd: a.monthlyBudgetNanoUsd,
  /** Its look (color, eyes, accessory); null = the default. */
  appearance: (a.appearance ?? null) as AgentAppearance | null,
  /** Its real photo (`/api/app/organizations/{orgId}/agents/{agentId}/photo/{file}`); null: the drawn look. */
  photo: a.photo ?? null,
  /** Its photo animated by state, one GIF each (docs/adr/doug-0167-animated-agent-pictures.md); null: still. */
  photoMoods: a.photo ? (a.photoMoods ?? null) : null,
  /** It may follow a light reply with a sticker or a GIF (ADR 0091). */
  mediaReplies: a.mediaReplies,
  /** What its media generation may spend (ADR doug-0011). */
  mediaMonthlyCredits: a.mediaMonthlyCredits,
  mediaAskAbove: a.mediaAskAbove ?? null,
  /** Where its `generate_image` draws (docs/adr/doug-0159-images-from-a-plan.md). */
  mediaImageVia: (MEDIA_IMAGE_VIAS.includes(a.mediaImageVia as MediaImageVia)
    ? a.mediaImageVia
    : "wallet") as MediaImageVia,
  /** Its voice on calls (ADR doug-0006): the one picked, or the one its id gives. */
  voice: liveVoiceFor(a.id, a.voice),
  /** Whether a person picked it (else it follows `liveVoiceFor`). */
  voiceChosen: a.voice != null,
  /** Its house voice (docs/adr/doug-0036-house-voice.md): the one picked, or one that sounds like its GPT-Live voice. */
  houseVoice: houseVoiceFor(a.id, a.houseVoice, a.voice),
  houseVoiceChosen: a.houseVoice != null,
  /** Its Gemini Live voice (docs/adr/doug-0157-gemini-live-voice.md): the one picked, or one like its GPT-Live voice. */
  geminiVoice: geminiVoiceFor(a.id, a.geminiVoice, a.voice),
  geminiVoiceChosen: a.geminiVoice != null,
  liveCallNotes: a.liveCallNotes ?? null,
  /** A built-in agent the product ships (ADR 0137): `right_hand`, the team's right hand. Null for the others. */
  builtin: a.builtin ?? null,
  /** "Responde a" (ADR 0148 addendum): the agent it reports to; null = its owner, else its setor's lead. */
  reportsToAgentId: a.reportsToAgentId ?? null,
  /** Its setup checklist (ADR 0155 §2): the role it started from and the steps confirmed; null = none. */
  setup: setupOf(a.setup),
  /** Its autonomy brakes (ADR 0131), with the defaults filled in. */
  brakes: autonomySettings(a.autonomyBrakes),
  /** How much it asks before acting (ADR 0173). */
  approvalsLevel: a.approvalsLevel,
  /** Whether that level is its own choice; false: it follows the workspace's. */
  approvalsLevelOwn: a.approvalsLevelOwn,
  /**
   * Whether it has a written reason to act without asking (docs/adr/doug-0152-auditable-ai-governance.md, part 2):
   * the apps ask for one before "Nunca perguntar" only when it has none. The words are the governance hub's.
   */
  neverAskReasonSet: !!a.neverAskReason?.trim(),
  /** Per-agent busy-message override (`steer` | `queue`), or null to inherit the workspace default. */
  busyMessageMode: isBusyMessageMode(a.busyMessageMode) ? a.busyMessageMode : null,
  createdAt: a.createdAt,
});

/** A handle as a tool's input names it ("@Ada ") → as stored ("ada"). */
export const handleOf = (raw: unknown) => String(raw).replace(/^@/, "").trim().toLowerCase();

/**
 * `handles` with the import ids they were written as read as their agents' handles now. An import gave an agent the other app's id
 * cut to 32 characters (`agent-e9665a97-c8d5-423f-ae59-25`, OpenBot.run's) until migration 0132 named it, and
 * routines, memory and messages written before still cite it: that handle is read again from the import's key
 * (`import_items.key`), never stored, and names the agent while no agent here has it as its own.
 */
async function importedHandles(db: Executor, orgId: string, handles: string[]): Promise<string[]> {
  const old = handles.filter((h) => HANDLE_PATTERN.test(h) && isIdHandle(h));
  if (old.length === 0) return handles;
  const key = sql<string>`left(lower(${importItems.key}), 32)`;
  const rows = await db
    .selectDistinctOn([key], { old: key, handle: agents.handle })
    .from(importItems)
    .innerJoin(agents, and(eq(agents.id, importItems.targetId), eq(agents.orgId, importItems.orgId)))
    .where(
      and(
        eq(importItems.orgId, orgId),
        eq(importItems.kind, "agent"),
        isNull(agents.archivedAt),
        inArray(key, old),
        sql`not exists (select 1 from ${agents} held where held.org_id = ${orgId}::uuid and held.handle = ${key})`,
      ),
    )
    // Two people who imported the same file: the first import held the handle (the second got a suffix).
    .orderBy(key, asc(importItems.createdAt));
  const now = new Map(rows.map((r) => [r.old, r.handle]));
  return handles.map((h) => now.get(h) ?? h);
}

type Named = { id: string; handle: string };

/**
 * Every handle that names an agent besides its own, with that agent and its handle now: the ones it had before a
 * rename (`previous_handles`), not an archived agent's, and not one an agent or a person has as their own (that @ is
 * theirs). The one place an old handle is read as an agent's: `currentHandles` maps by it, and the agent list gives
 * the apps each agent's (`oldHandlesByAgent`) for the mentions in old messages. Per process: a rename or an archive
 * here drops it, another replica's within the cache's TTL.
 */
function loadOldHandles(db: Executor, orgId: string): Promise<Map<string, Named>> {
  return caches.agents.getOrLoad(`${orgId}:old-handles`, async () => {
    const rows = rowsOf<Named & { old: string }>(
      await db.execute(sql`select distinct u.value as old, ag.id, ag.handle
        from ${agents} ag cross join json_each(ag.previous_handles) as u
        where ag.org_id = ${orgId}::uuid and ag.archived_at is null
          and not exists (select 1 from ${agents} held where held.org_id = ${orgId}::uuid and held.handle = u.value)
          and not exists (select 1 from ${organizationMembers} om
            where om.org_id = ${orgId}::uuid and om.handle = u.value)
        order by u.value, ag.created_at`),
    );
    return new Map(rows.map((r) => [r.old, { id: r.id, handle: r.handle }]));
  }) as Promise<Map<string, Named>>;
}

/**
 * `handles` (lower case, without the @) as their agents have them now, in the same order (`loadOldHandles`, then
 * `importedHandles`). What
 * reads a handle someone wrote asks here (a message's mentions, a tool's input, a routine's or a note's text), so an
 * agent renamed from @ada to @claudio still answers to @ada.
 */
export async function currentHandles(db: Executor, orgId: string, handles: string[]): Promise<string[]> {
  if (handles.length === 0) return handles;
  const old = await loadOldHandles(db, orgId);
  return importedHandles(
    db,
    orgId,
    handles.map((h) => old.get(h)?.handle ?? h),
  );
}

/** The old handles that still name each agent (`loadOldHandles`), by its id. */
export async function oldHandlesByAgent(db: Executor, orgId: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const [old, a] of await loadOldHandles(db, orgId)) out.set(a.id, [...(out.get(a.id) ?? []), old]);
  return out;
}

/** `@handles` (a tool's input, old ones too) → the organization's agents that aren't archived; the missing ones by handle. */
export async function agentsByHandle(db: Executor, orgId: string, raw: unknown, options: { archived?: boolean } = {}) {
  const written = (Array.isArray(raw) ? raw : []).map(handleOf);
  const current = await currentHandles(db, orgId, written);
  const handles = [...new Set(current)];
  const rows =
    handles.length === 0
      ? []
      : await db
          .select({ id: agents.id, handle: agents.handle, name: agents.name })
          .from(agents)
          .where(
            and(
              eq(agents.orgId, orgId),
              inArray(agents.handle, handles),
              isNull(options.archived ? agents.deletedAt : agents.archivedAt),
            ),
          );
  const missing = handles.filter((h) => !rows.some((r) => r.handle === h));
  /** The row a handle as written names, an old one included. */
  const rowOf = (h: unknown) => {
    const now = current[written.indexOf(handleOf(h))] ?? handleOf(h);
    return rows.find((r) => r.handle === now);
  };
  return { handles, rows, missing, rowOf };
}

/** `getAgent` through the per-process cache (run path). */
export function getAgentCached(db: Database, orgId: string, agentId: string): Promise<Agent | null> {
  return caches.agents.getOrLoad(`${orgId}:${agentId}`, () => getAgent(db, orgId, agentId)) as Promise<Agent | null>;
}
